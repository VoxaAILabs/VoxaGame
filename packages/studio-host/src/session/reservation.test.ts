import fs, { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { editSpeed, initializeDraftWorkspace, openDraft } from "./draft-publication.fixture.js";

it("keeps both originals if a writer claims the reserved name at the archive operation", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mirror-reserved-"));
  try {
    await initializeDraftWorkspace(dir);
    const s = await openDraft(dir, true);
    await editSpeed(s, 3);
    const file = path.join(dir, "src/config.json");
    const prior = await readFile(file, "utf8");
    const old = await stat(file, { bigint: true });
    const external = JSON.parse(prior);
    external.values.speed = 13;
    const bytes = JSON.stringify(external);
    const { link, rename } = fs;
    let occupied = "";
    async function claim(a: unknown, b: unknown) {
      if (path.basename(String(a)) === "previous-config" && path.basename(path.dirname(String(b))) === "previous-configs") {
        occupied = String(b);
        await writeFile(occupied, bytes, { flag: "wx" });
      }
    }
    vi.spyOn(fs, "rename").mockImplementation(async (a, b) => { await claim(a, b); return rename(a, b); });
    vi.spyOn(fs, "link").mockImplementation(async (a, b) => { await claim(a, b); return link(a, b); });
    syncBuiltinESMExports();
    expect((await editSpeed(s, 7)).result.status).toBe("accepted");
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    for (let i = 0; i < 2; i++) {
      const fresh = await openDraft(dir, true);
      expect(fresh.getSnapshot().documentView.values.speed).toBe(7);
      expect(await readFile(occupied, "utf8")).toBe(bytes);
      const info = await fresh.getRecoveryInfo();
      const record = info.records.find(x => x.path.includes("/mirror-conflict-"));
      expect(record).toMatchObject({ kind: "transaction", incomplete: false });
      const saved = path.join(dir, record!.path, "previous-config");
      expect(await readFile(saved, "utf8")).toBe(prior);
      expect(await stat(saved, { bigint: true })).toMatchObject({ ino: old.ino, dev: old.dev, nlink: 1n });
      expect(await stat(occupied)).toMatchObject({ nlink: 1 });
      expect(await stat(file)).toMatchObject({ nlink: 1 });
    }
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

it("finishes an interrupted exclusive claim exactly once while retaining the original descriptor", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mirror-claim-"));
  try {
    await initializeDraftWorkspace(dir);
    const s = await openDraft(dir, true);
    await editSpeed(s, 3);
    const live = path.join(dir, "src/config.json");
    const handle = await fs.open(live, "r+");
    try {
      const original = await handle.stat({ bigint: true });
      const remove = fs.rm;
      const pending = path.join(s.getSessionDir(), "mirror-pending");
      vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
        if (String(file).startsWith(path.join(pending, "previous-config.release-"))) throw new Error("defer claim cleanup");
        return remove(file, options);
      });
      syncBuiltinESMExports();
      expect((await editSpeed(s, 7)).result.status).toBe("accepted");
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      const intent = JSON.parse(await readFile(path.join(pending, "intent.json"), "utf8"));
      const saved = path.join(s.getSessionDir(), "previous-configs", intent.reservation.name);
      expect((await stat(saved, { bigint: true })).ino).toBe(original.ino);
      expect((await stat(live)).nlink).toBe(1);
      for (let i = 0; i < 2; i++) {
        const fresh = await openDraft(dir, true);
        expect(fresh.getSnapshot().documentView.values.speed).toBe(7);
        const info = await fresh.getRecoveryInfo();
        expect(info.records.map(r => r.kind)).toEqual(["config", "config"]);
        expect(await stat(saved, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino, nlink: 1n });
      }
      const bytes = JSON.parse(await readFile(saved, "utf8"));
      bytes.values.speed = 16;
      await handle.truncate(0);
      await handle.writeFile(JSON.stringify(bytes));
      await handle.sync();
      expect(JSON.parse(await readFile(saved, "utf8")).values.speed).toBe(16);
      expect(JSON.parse(await readFile(live, "utf8")).values.speed).toBe(7);
    } finally { await handle.close(); }
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});
