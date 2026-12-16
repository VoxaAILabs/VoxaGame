import { randomUUID } from "node:crypto";
import fs, { link, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { workspaceRecoveryInventory } from "@pressmake/core";
import { initializeDraftWorkspace } from "./draft-publication.fixture.js";
import { recoverProjectConfig } from "./draft-config-mirror.js";

it.each([
  ["legacy", true], ["transaction-bound", true], ["transaction-bound", false],
])("resumes a %s mirror archive with original already saved=%s", async (format, landed) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mirror-archive-"));
  try {
    const live = await initializeDraftWorkspace(dir);
    const session = path.join(dir, ".pressmake/creator-session");
    const pending = path.join(session, "mirror-pending");
    const name = "mirror-conflict-" + randomUUID();
    const archive = path.join(session, name);
    const key = "previous-config";
    await mkdir(pending, { recursive: true });
    await mkdir(archive);
    const originalPath = path.join(landed ? archive : pending, key);
    await writeFile(originalPath, "displaced original");
    if (landed) await writeFile(path.join(pending, key), "later save");
    await writeFile(path.join(pending, "previous-journal"), "prior journal");
    await writeFile(path.join(pending, "note.txt"), "private note");
    await writeFile(path.join(pending, "intent.json"), JSON.stringify({ generation: "old", hadJournal: true }));
    const bucket = await stat(archive, { bigint: true });
    const original = await stat(originalPath, { bigint: true });
    const owner = await stat(pending, { bigint: true });
    const record = format === "legacy" ? "archive-original.json" : `archive-original-${owner.dev}-${owner.ino}.json`;
    if (format === "transaction-bound") await writeFile(path.join(pending, "archive-original.json"), "private attachment");
    await writeFile(path.join(pending, record), JSON.stringify({
      name, key, directory: `${bucket.dev}-${bucket.ino}`, file: `${original.dev}-${original.ino}`,
    }));

    for (let i = 0; i < 2; i++) {
      await recoverProjectConfig(dir);
      expect(await readdir(session)).not.toContain("mirror-pending");
      expect(await readFile(path.join(archive, key), "utf8")).toBe("displaced original");
      expect(await stat(path.join(archive, key), { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino });
      if (landed) expect(await readFile(path.join(archive, "transaction", key), "utf8")).toBe("later save");
      expect(await readFile(path.join(archive, "transaction/previous-journal"), "utf8")).toBe("prior journal");
      expect(await readFile(path.join(archive, "transaction/note.txt"), "utf8")).toBe("private note");
      if (format === "transaction-bound") {
        expect(await readFile(path.join(archive, "transaction/archive-original.json"), "utf8")).toBe("private attachment");
      }
      expect(await readFile(path.join(dir, "src/config.json"), "utf8")).toBe(live);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function recoverWithLegacyAttachment(leaf: string, unreadable: boolean) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "legacy-mirror-attachment-"));
  try {
    const config = await initializeDraftWorkspace(dir);
    const live = path.join(dir, "src/config.json");
    const session = path.join(dir, ".pressmake/creator-session");
    const pending = path.join(session, leaf);
    const splitting = leaf === "mirror-separate";
    const key = splitting ? "original" : "previous-config";
    const attachment = "archive-original.json";
    const original = path.join(pending, key);
    await mkdir(pending, { recursive: true });
    await rename(live, original);
    const prior = await stat(original, { bigint: true });
    const historical = "4096-1234567890000-legacy.json";
    const history = path.join(session, "previous-configs", historical);
    if (splitting) {
      await mkdir(path.dirname(history));
      await link(original, history);
    } else {
      await writeFile(path.join(pending, "next-config"), "unpublished config");
    }
    const attachmentBytes = splitting ? Buffer.from(JSON.stringify({
      name: "mirror-conflict-00000000-0000-4000-8000-000000000000", directory: "0-0", file: `${prior.dev}-${prior.ino}`, key,
    })) : Buffer.from([0xff, 0, 0x7b]);
    await writeFile(path.join(pending, attachment), attachmentBytes);
    const witness = await stat(path.join(pending, attachment), { bigint: true });
    const intent = splitting ? { anchor: historical, target: null } : { generation: "legacy", hadJournal: false };
    await writeFile(path.join(pending, "intent.json"), JSON.stringify(intent));
    const read = fs.readFile;
    const probe = unreadable ? vi.spyOn(fs, "readFile").mockImplementation(async (file, options) => {
      if (typeof file === "string" && path.basename(file) === attachment) {
        throw Object.assign(new Error("fixture cannot read " + file), { code: "EACCES" });
      }
      return read(file, options);
    }) : undefined;
    syncBuiltinESMExports();

    for (let i = 0; i < 2; i++) {
      await recoverProjectConfig(dir);
      const paths = await readdir(session);
      expect(paths).not.toContain(leaf);
      const [archive] = paths.filter(name => name.startsWith("mirror-conflict-"));
      const kept = path.join(session, archive!, attachment);
      const saved = splitting ? history : path.join(session, archive!, key);
      expect(await read(kept)).toEqual(attachmentBytes);
      expect(await stat(kept, { bigint: true })).toMatchObject({ dev: witness.dev, ino: witness.ino });
      expect(await stat(saved, { bigint: true })).toMatchObject({ dev: prior.dev, ino: prior.ino, nlink: 1n });
      expect(await readFile(saved, "utf8")).toBe(config);
      expect(await readFile(live, "utf8")).toBe(config);
      expect((await stat(live, { bigint: true })).ino).not.toBe(prior.ino);
    }
    if (probe) {
      expect(probe.mock.calls.filter(([file]) => typeof file === "string" && path.basename(file) === attachment)
        .map(([file]) => file)).toEqual([path.join(pending, attachment)]);
    }
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
}

it.each(["mirror-pending", "mirror-separate"])("preserves a legacy attachment while recovering %s", async leaf => {
  await recoverWithLegacyAttachment(leaf, false);
});

it.each(["mirror-pending", "mirror-separate"])("recovers %s while an unbound legacy attachment body is unreadable", async leaf => {
  await recoverWithLegacyAttachment(leaf, true);
});

it.each([
  ["malformed", "Invalid mirror archive receipt"],
  ["unreadable", "Could not read mirror archive receipt"],
  ["wrong directory", "Mirror archive changed"],
  ["unverified original", "Mirror original could not be verified"],
  ["occupied transaction", "Mirror archive transaction already exists"],
])("retains the archive and intent with a %s receipt state", async (state, diagnostic) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "owned-mirror-attachment-"));
  try {
    const live = await initializeDraftWorkspace(dir);
    const session = path.join(dir, ".pressmake/creator-session");
    const pending = path.join(session, "mirror-pending");
    const name = "mirror-conflict-" + randomUUID();
    const archive = path.join(session, name);
    await mkdir(pending, { recursive: true });
    await mkdir(archive);
    const original = path.join(pending, "previous-config");
    const intentFile = path.join(pending, "intent.json");
    const intent = JSON.stringify({ generation: "old", hadJournal: false });
    await writeFile(original, "recoverable original");
    await writeFile(intentFile, intent);
    const owner = await stat(pending, { bigint: true });
    const bucket = await stat(archive, { bigint: true });
    const prior = await stat(original, { bigint: true });
    const record = path.join(pending, `archive-original-${owner.dev}-${owner.ino}.json`);
    const receipt = state === "malformed" ? "{" : JSON.stringify({
      name, key: "previous-config",
      directory: state === "wrong directory" ? "0-0" : `${bucket.dev}-${bucket.ino}`,
      file: state === "unverified original" ? "0-0" : `${prior.dev}-${prior.ino}`,
    });
    await writeFile(record, receipt);
    if (state === "occupied transaction") await mkdir(path.join(archive, "transaction"));
    const read = fs.readFile;
    if (state === "unreadable") {
      vi.spyOn(fs, "readFile").mockImplementation(async (file, options) => {
        if (file === record) throw Object.assign(new Error("fixture read failed"), { code: "EIO" });
        return read(file, options);
      });
      syncBuiltinESMExports();
    }

    for (let i = 0; i < 2; i++) {
      const recovery = expect(recoverProjectConfig(dir)).rejects;
      if (state === "unreadable") {
        await recovery.toMatchObject({ message: diagnostic + " at " + record, code: "EIO", cause: { code: "EIO" } });
      } else await recovery.toThrow(diagnostic);
      expect(await read(record, "utf8")).toBe(receipt);
      expect(await readFile(intentFile, "utf8")).toBe(intent);
      expect(await readFile(original, "utf8")).toBe("recoverable original");
      expect(await readFile(path.join(dir, "src/config.json"), "utf8")).toBe(live);
      expect(await readdir(archive)).toEqual(state === "occupied transaction" ? ["transaction"] : []);
    }
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(["archive", "resume", "split", "early"])(
  "keeps the original writer and the concurrent replacement across two opens: %s", async phase => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "owner-"));
    const meta = path.join(dir, ".pressmake");
    const session = path.join(meta, "creator-session");
    const live = path.join(dir, "src/config.json");
    const split = phase === "split";
    const txn = path.join(session, split ? "mirror-separate" : "mirror-pending");
    const src = path.join(txn, split ? "original" : "previous-config");
    const name = "4096-1234567890000-" + randomUUID() + ".json";
    const dst = split ? path.join(meta, "restore-abc123/work/src/config.json") : path.join(session, "previous-configs", name);
    const other = "另存的新正文\n";
    const late = "迟到的写入\n";
    const body = await initializeDraftWorkspace(dir);
    await mkdir(txn, { recursive: true });
    await mkdir(path.dirname(dst), { recursive: true });
    if (split) {
      await link(live, dst);
      await rename(live, src);
      await writeFile(path.join(txn, "intent.json"), JSON.stringify({
        anchor: { restore: "restore-abc123", area: "work" }, target: null,
      }));
    } else {
      await writeFile(src, "old");
      await link(live, path.join(txn, "next-config"));
      if (phase === "resume" || phase === "early") await link(src, dst);
      await writeFile(path.join(txn, "intent.json"), JSON.stringify({
        phase: "installed", generation: "generation", hadJournal: false, reservation: { name, charge: 4096 },
      }));
    }
    const fd = await open(src, "r+");
    const old = await fd.stat({ bigint: true });
    let replaced = false;
    const save = async () => {
      await writeFile(dst + ".tmp", other, { flag: "wx" });
      await rename(dst + ".tmp", dst);
      await fd.truncate(0);
      await fd.writeFile(late);
      await fd.sync();
      expect(await readFile(dst, "utf8")).toBe(other);
      replaced = true;
    };
    try {
      if (phase === "early") await save();
      const remove = fs.rm;
      vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
        if (String(file).startsWith(src + ".release-") && !replaced) await save();
        await remove(file, options);
      });
      syncBuiltinESMExports();
      for (let i = 0; i < 2; i++) {
        await recoverProjectConfig(dir);
        vi.restoreAllMocks();
        syncBuiltinESMExports();
        const info = await workspaceRecoveryInventory(dir);
        const files = (await readdir(meta, { recursive: true })).map(item => path.join(meta, item));
        const found: string[] = [];
        for (const file of files) {
          const s = await stat(file, { bigint: true });
          if (s.isFile() && s.ino === old.ino && s.dev === old.dev) {
            found.push(file);
          }
        }
        expect(await readFile(live, "utf8")).toBe(body);
        expect((await stat(live)).nlink).toBe(1);
        expect(info.capacity.find(r => r.kind === "config")?.admittedBytes).toBe(split ? 0 : 4096);
        expect(replaced).toBe(true);
        expect(await readFile(dst, "utf8")).toBe(other);
        expect((await stat(dst)).nlink).toBe(1);
        expect((await fd.stat()).nlink).toBe(1);
        expect(found).toHaveLength(1);
        expect(await readFile(found[0]!, "utf8")).toBe(late);
        expect(info.records.some(r => found[0]!.startsWith(path.join(dir, r.path) + path.sep))).toBe(true);
      }
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await fd.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.each(["park", "return", "competing-directory"])(
  "recovers the complete history bucket at the private handoff boundary: %s", async phase => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "recovery-bucket-"));
    const session = path.join(dir, ".pressmake/creator-session");
    const history = path.join(session, "previous-configs");
    const pending = path.join(session, "mirror-pending");
    const prev = path.join(pending, "previous-config");
    const name = "4096-1234567890000-" + randomUUID() + ".json";
    const saved = path.join(history, name);
    const sibling = path.join(history, "4096-prior.json");
    const body = await initializeDraftWorkspace(dir);
    await mkdir(pending, { recursive: true });
    await mkdir(history);
    await writeFile(sibling, "unrelated");
    const identity = await stat(sibling, { bigint: true });
    await writeFile(prev, "original");
    const editor = await open(prev, "r+");
    const original = await editor.stat({ bigint: true });
    await writeFile(path.join(pending, "intent.json"), JSON.stringify({
      phase: "installed", generation: "test", hadJournal: false, reservation: { name, charge: 4096 },
    }));
    let hit = false;
    try {
      const move = fs.rename;
      vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
        if (b === history && phase === "return") {
          hit = true;
          throw new Error("defer return");
        }
        await move(a, b);
        if (a !== history || !path.basename(String(b)).startsWith("history-")) return;
        hit = true;
        if (phase === "park") throw new Error("defer park");
        if (phase === "competing-directory") {
          await mkdir(history);
          await writeFile(saved, "other save", { flag: "wx" });
        }
      });
      syncBuiltinESMExports();
      if (phase === "competing-directory") await recoverProjectConfig(dir);
      else await expect(recoverProjectConfig(dir)).rejects.toThrow("defer");
      expect(hit).toBe(true);
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await editor.truncate(0);
      await editor.writeFile("late");
      await editor.sync();
      for (let i = 0; i < 2; i++) {
        await recoverProjectConfig(dir);
        expect(await readFile(path.join(dir, "src/config.json"), "utf8")).toBe(body);
        expect(await stat(sibling, { bigint: true })).toMatchObject({ ino: identity.ino, dev: identity.dev, nlink: 1n });
        expect(await readFile(sibling, "utf8")).toBe("unrelated");
        expect(await stat(saved, { bigint: true })).toMatchObject({ ino: original.ino, dev: original.dev, nlink: 1n });
        expect(await readFile(saved, "utf8")).toBe("late");
        const info = await workspaceRecoveryInventory(dir);
        expect(info.capacity.find(r => r.kind === "config")).toMatchObject({ count: 2, admittedBytes: 8192 });
        const conflicts = info.records.filter(r => r.path.includes("mirror-conflict-"));
        if (phase === "competing-directory") {
          expect(conflicts).toHaveLength(1);
          const root = path.join(dir, conflicts[0]!.path);
          const other = (await readdir(root, { recursive: true })).find(f => path.basename(f) === name);
          expect(await readFile(path.join(root, other!), "utf8")).toBe("other save");
        } else expect(conflicts).toHaveLength(0);
      }
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await editor.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.each(["config.json", "level.txt"])("continues a three-name split after its anchor is replaced: %s", async name => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "recovery-multiple-"));
  const original = await initializeDraftWorkspace(dir);
  const live = path.join(dir, "src", name);
  if (name === "level.txt") await writeFile(live, original);
  const meta = path.join(dir, ".pressmake");
  const previous = path.join(meta, "creator-session/mirror-separate/original");
  const backup = path.join(meta, "restore-abc123/backup/src", name);
  const work = path.join(meta, "restore-abc123/work/src", name);
  for (const f of [backup, work]) {
    await mkdir(path.dirname(f), { recursive: true });
    await link(live, f);
  }
  const fd = await open(live, "r+");
  const old = await fd.stat({ bigint: true });
  let changed = false;
  const remove = fs.rm;
  const move = fs.rename;
  try {
    vi.spyOn(fs, "rm").mockImplementation(async (file, options) => {
      if (String(file).startsWith(previous + ".release-") && !changed) {
        changed = true;
        await writeFile(backup + ".writer", "different");
        await move(backup + ".writer", backup);
        await fd.truncate(0);
        await fd.writeFile(original + "\n");
        await fd.sync();
      }
      await remove(file, options);
    });
    syncBuiltinESMExports();
    if (name === "level.txt") {
      vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
        await move(a, b);
        if (a === path.dirname(previous) && path.basename(String(b)).startsWith("mirror-conflict-")) {
          throw new Error("after retaining old inode");
        }
      });
      syncBuiltinESMExports();
      await expect(recoverProjectConfig(dir)).rejects.toThrow("after retaining old inode");
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    for (let i = 0; i < 2; i++) {
      await recoverProjectConfig(dir);
      expect(changed).toBe(true);
      const inventory = await workspaceRecoveryInventory(dir);
      const conflict = inventory.records.find(row => row.path.includes("mirror-conflict-"));
      const retained = path.join(dir, conflict!.path, "retained-original");
      expect(await stat(retained, { bigint: true })).toMatchObject({ dev: old.dev, ino: old.ino, nlink: 1n });
      expect(await readFile(backup, "utf8")).toBe("different");
      expect(await readFile(work, "utf8")).toBe(original);
      expect(await readFile(retained, "utf8")).toBe(original + "\n");
      expect((await stat(live)).nlink).toBe(1);
      expect(await readFile(live, "utf8")).toBe(original + "\n");
    }
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await fd.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// Deny only parent-directory renames, as on volumes where a descendant
// remains open. File moves, history inventory and the editor are real.
it.each(["mirror-pending", "previous-workspaces/4096-older", "restore-abc123/backup", "save-during-return", "resume-return"])(
  "keeps a writer recoverable when its directory cannot be renamed: %s", async location => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "held-config-"));
    const body = await initializeDraftWorkspace(dir);
    const live = path.join(dir, "src/config.json");
    const meta = path.join(dir, ".pressmake");
    const session = path.join(meta, "creator-session");
    const mirror = location === "mirror-pending";
    const history = location.endsWith("-return") ? "restore-abc123/backup" : location;
    const bucket = mirror ? path.join(session, location) : path.join(meta, history, "src");
    const original = path.join(bucket, mirror ? "previous-config" : "config.json");
    const name = "4096-1234567890000-" + randomUUID() + ".json";
    const other = path.join(session, "previous-configs", name);
    await mkdir(path.dirname(other), { recursive: true });
    await mkdir(bucket, { recursive: true });
    await writeFile(original, body);
    await writeFile(path.join(bucket, "unknown.txt"), "private note");
    const editor = await open(original, "r+");
    try {
      const old = await editor.stat({ bigint: true });
      await link(original, other);
      if (mirror) {
        await link(live, path.join(bucket, "next-config"));
        await writeFile(path.join(bucket, "intent.json"), JSON.stringify({
          phase: "installed", generation: "installed", hadJournal: false, reservation: { name, charge: 4096 },
        }));
        await writeFile(other + ".tmp", "later save");
        await rename(other + ".tmp", other);
      }
      let denied = 0;
      const move = fs.rename;
      vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
        if (a === bucket && (await stat(original, { bigint: true }).catch(() => null))?.ino === old.ino) {
          denied++;
          throw Object.assign(new Error("open descendant"), { code: "EPERM" });
        }
        return move(a, b);
      });
      const remove = fs.rm;
      let injected = false;
      if (location.endsWith("-return")) {
        vi.spyOn(fs, "rm").mockImplementation(async (file, opts) => {
          await remove(file, opts);
          if (!String(file).startsWith(path.join(session, "mirror-separate", "retained-original.release-")) || injected) return;
          injected = true;
          if (location === "resume-return") throw new Error("interrupted before exclusive return");
          await writeFile(original, "racing save", { flag: "wx" });
        });
      }
      syncBuiltinESMExports();
      if (location === "resume-return") {
        await expect(recoverProjectConfig(dir)).rejects.toThrow("interrupted before exclusive return");
      }
      await recoverProjectConfig(dir);
      expect(injected).toBe(location.endsWith("-return"));
      expect(denied).toBe(1);
      await editor.truncate(0);
      await editor.writeFile("late write");
      await editor.sync();
      await recoverProjectConfig(dir);
      expect(await readFile(live, "utf8")).toBe(body);
      expect(await readFile(other, "utf8")).toBe(mirror ? "later save" : body);
      expect((await stat(other)).nlink).toBe(1);
      expect((await editor.stat()).nlink).toBe(1);
      const inventory = await workspaceRecoveryInventory(dir);
      expect(inventory.capacity.find(r => r.kind === "config")?.admittedBytes).toBe(4096);
      const files = (await readdir(meta, { recursive: true })).map(f => path.join(meta, f));
      const hits: string[] = [];
      for (const file of files) if ((await stat(file, { bigint: true })).ino === old.ino) hits.push(file);
      expect(hits).toHaveLength(1);
      expect(await readFile(hits[0]!, "utf8")).toBe("late write");
      if (location === "save-during-return") expect(await readFile(original, "utf8")).toBe("racing save");
      else if (!mirror) expect(hits[0]).toBe(original);
      expect(inventory.records.some(r => hits[0]!.startsWith(path.join(dir, r.path) + path.sep))).toBe(true);
      expect(await readFile(files.find(f => f.endsWith("unknown.txt"))!, "utf8")).toBe("private note");
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      await editor.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
