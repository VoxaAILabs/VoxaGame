import { mkdir, mkdtemp, readFile, rm, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { computeTrackedSourceDigest } from "@pressmake/protocol/node";
import { editSpeed, initializeDraftWorkspace, openDraft } from "./draft-publication.fixture.js";

it.each(["derived", "journal", "mirror"])("restores exact config, base digest and retryability on %s publication failure", async (failure) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-mirror-failure-"));
  try {
    const initial = await initializeDraftWorkspace(dir);
    const session = await openDraft(dir, true);
    const first = await editSpeed(session, 3);
    expect(first.result.status).toBe("accepted");
    const config = path.join(dir, "src/config.json");
    const journal = path.join(session.getSessionDir(), "journal.json");
    const saved = await readFile(journal, "utf8");
    const bytes = await readFile(config, "utf8");
    expect(bytes).not.toBe(initial);
    const digest = await computeTrackedSourceDigest(dir);
    const blocked = failure === "derived" ? path.join(session.getSessionDir(), "entity-patches.json") : journal;
    if (failure === "derived") {
      await rename(blocked, blocked + ".saved");
      await mkdir(blocked);
      await expect(editSpeed(session, 7)).rejects.toThrow();
      await rm(blocked, { recursive: true });
      await rename(blocked + ".saved", blocked);
    } else {
      const original = fs.rename;
      const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (failure === "journal" ? to === journal : from === config) {
          expect(await readFile(config, "utf8")).toBe(bytes);
          throw Object.assign(new Error("Injected publication failure"), { code: "EIO" });
        }
        await original(from, to);
      });
      syncBuiltinESMExports();
      try { await expect(editSpeed(session, 7)).rejects.toThrow("Injected publication failure"); }
      finally { spy.mockRestore(); syncBuiltinESMExports(); }
    }
    expect(await readFile(config, "utf8")).toBe(bytes);
    expect(await computeTrackedSourceDigest(dir)).toBe(digest);
    expect(await readFile(journal, "utf8")).toBe(saved);
    expect(session.getSnapshot().documentView.values.speed).toBe(3);
    const reopened = await openDraft(dir, true);
    expect(reopened.getSnapshot()).toMatchObject({ documentRevision: 1, undoCount: 1, documentView: { values: { speed: 3 } } });
    expect((await editSpeed(reopened, 7)).result.status).toBe("accepted");
    expect(JSON.parse(await readFile(config, "utf8")).values.speed).toBe(7);
    expect((await openDraft(dir, true)).getSnapshot().documentView.values.speed).toBe(7);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("keeps v1 receipts inline and compacts only the primary draft journal", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-journal-json-"));
  try {
    await initializeDraftWorkspace(dir);
    const session = await openDraft(dir);
    const first = await editSpeed(session, 3);
    expect(first.result.status).toBe("accepted");
    const file = path.join(session.getSessionDir(), "journal.json");
    const bytes = await readFile(file, "utf8");
    const journal = JSON.parse(bytes);
    expect(journal.schemaVersion).toBe(1);
    // The caller receives a final elapsed time after the journal is durable.
    expect(journal.processedOpResults).toEqual([["speed-3", { ...first.result, persistedMs: expect.any(Number) }]]);
    expect(bytes).toBe(JSON.stringify(journal) + "\n");
    const config = await readFile(path.join(session.getSessionDir(), "config.draft.json"), "utf8");
    expect(config).toBe(JSON.stringify(JSON.parse(config), null, 2) + "\n");
    session.close();
    const legacy = JSON.stringify(journal, null, 2) + "\n";
    await fs.writeFile(file, legacy);
    const reopened = await openDraft(dir);
    expect((await editSpeed(reopened, 3)).result).toEqual(journal.processedOpResults[0][1]);
    expect(await readFile(file, "utf8")).toBe(legacy);
    reopened.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
