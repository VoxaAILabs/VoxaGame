import { writeFileSync } from "node:fs";
import fs, { mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalCasStore } from "./store.js";
import { checkHistoryCapacity, projectHistoryCapacity, workspaceRecoveryInventory, workspaceRecoveryPaths } from "./recovery-files.js";

let root: string;
let live: string;
let store: LocalCasStore;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "pm-previous-"));
  live = path.join(root, "game");
  await mkdir(path.join(live, "src"), { recursive: true });
  store = new LocalCasStore(path.join(root, "cas"));
  await store.init();
});

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(root, { recursive: true, force: true });
});

async function versions() {
  const file = path.join(live, "src/main.ts");
  await writeFile(file, "next");
  const next = await store.snapshotSource(live);
  await writeFile(file, "prev");
  const prev = await store.snapshotSource(live);
  const apply = (beforeApply = async () => {}) =>
    store.restoreSource(next.sourceRev, live, { expectedDisplacedSourceRev: prev.sourceRev, beforeApply });
  return { file, apply, next, prev };
}

it("keeps the displaced inode writable after cleanup without duplicating shared assets", async () => {
  const asset = path.join(live, "asset.bin");
  await writeFile(asset, Buffer.alloc(1024 * 1024, 7));
  const ino = (await fs.stat(asset, { bigint: true })).ino;
  const parent = await stat(path.join(live, "src"), { bigint: true });
  const { file, apply, next } = await versions();
  const handle = await open(file, "r+");
  const prior = await handle.stat({ bigint: true });
  try {
    expect(await apply()).toBeUndefined();
    expect(await fs.stat(asset, { bigint: true })).toMatchObject({ ino });
    if (process.platform === "win32") {
      expect(await stat(path.dirname(file), { bigint: true })).toMatchObject({ dev: parent.dev, ino: parent.ino });
    }
    await handle.writeFile("external write after restore returned");
    await handle.sync();
  } finally { await handle.close(); }
  const [rel] = await workspaceRecoveryPaths(live);
  const history = path.join(live, rel!);
  const [name] = await readdir(history);
  expect(await readdir(path.join(history, name!))).toEqual(["src"]);
  const saved = path.join(history, name!, "src/main.ts");
  expect(await stat(saved, { bigint: true })).toMatchObject({ dev: prior.dev, ino: prior.ino, nlink: 1n });
  expect(await readFile(saved, "utf8")).toBe("external write after restore returned");
  await store.verifyWorkspaceMatchesSourceRev(live, next.sourceRev);
});

it.each(["original", "unknown-entry", "same-byte-replacement"])(
  "reconciles an ordinary single-file backup after directory EPERM: %s", async scenario => {
    // Retain the common directory on all platforms, even without slot receipts.
    await writeFile(path.join(live, "src/shared"), "unchanged");
    const { file, apply, next } = await versions();
    const parked = path.join(root, "parked");
    const editor = await open(file, "r+");
    try {
      const original = await editor.stat({ bigint: true });
      const move = fs.rename;
      let denied = false;
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (path.basename(String(from)) !== "backup") return move(from, to);
        const displaced = path.join(String(from), "src/main.ts");
        if (!denied && scenario === "unknown-entry") {
          await writeFile(path.join(String(from), "src/note.txt"), "author note", { flag: "wx" });
        }
        if (!denied && scenario === "same-byte-replacement") {
          await move(displaced, parked);
          await writeFile(displaced, "prev", { flag: "wx" });
        }
        denied = true;
        throw Object.assign(new Error("open descendant"), { code: "EPERM" });
      });
      syncBuiltinESMExports();
      const retained = await apply();
      expect(denied).toBe(true);
      const history = path.join(live, ".pressmake/previous-workspaces");
      const names = await readdir(history);
      let saved: string;
      if (scenario === "original") {
        expect(retained).toBeUndefined();
        expect(names).toHaveLength(1);
        saved = path.join(history, names[0]!, "src/main.ts");
        expect((await projectHistoryCapacity(live))[0]).toMatchObject({ count: 1, admittedBytes: 4096 });
      } else {
        expect(retained).toMatch(/^\.pressmake\/restore-\w+\/backup$/);
        expect(await workspaceRecoveryPaths(live)).toContain(path.posix.dirname(retained!));
        expect(names).toEqual([]);
        const backup = path.join(live, retained!, "src");
        saved = path.join(backup, "main.ts");
        if (scenario === "unknown-entry") {
          expect(await readFile(path.join(backup, "note.txt"), "utf8")).toBe("author note");
        } else {
          expect((await stat(saved, { bigint: true })).ino).not.toBe(original.ino);
          expect(await readFile(saved, "utf8")).toBe("prev");
          saved = parked;
        }
      }
      expect(await stat(saved, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino, nlink: 1n });
      await editor.writeFile("late");
      await editor.sync();
      expect(await readFile(saved, "utf8")).toBe("late");
      await store.verifyWorkspaceMatchesSourceRev(live, next.sourceRev);
    } finally { await editor.close(); }
  },
);

it("never overwrites an author save arriving after the final destination check", async () => {
  await writeFile(path.join(live, "src/shared"), "unchanged");
  const { file, next, prev } = await versions();
  const original = await stat(file, { bigint: true });
  let checks = 0;
  await expect(store.restoreSource(next.sourceRev, live, {
    expectedDisplacedSourceRev: prev.sourceRev,
    beforeApply: () => store.verifyWorkspaceMatchesSourceRev(live, prev.sourceRev),
    assertCurrent() {
      // First the live file is displaced, then the replacement is installed.
      if (++checks === 2) writeFileSync(file, "concurrent save", { flag: "wx" });
    },
  })).rejects.toThrow(/Restore interrupted.*backup retained/);
  expect(checks).toBe(2);
  expect(await readFile(file, "utf8")).toBe("concurrent save");
  const paths = await workspaceRecoveryPaths(live);
  const transactions = paths.filter(name => name.startsWith(".pressmake/restore-"));
  expect(transactions).toHaveLength(1);
  const backup = path.join(live, transactions[0]!, "backup/src/main.ts");
  expect(await stat(backup, { bigint: true })).toMatchObject({ dev: original.dev, ino: original.ino, nlink: 1n });
  expect(await readFile(backup, "utf8")).toBe("prev");
  expect(await readFile(path.join(live, transactions[0]!, "work/src/main.ts"), "utf8")).toBe("next");
  await store.verifySealedSource(prev.sourceRev);
  await store.verifySealedSource(next.sourceRev);
});

it("keeps the old transaction discoverable if retiring the backup fails", async () => {
  const { file, apply } = await versions();
  const rename = fs.rename;
  vi.spyOn(fs, "rename").mockImplementation(async (src, dst) => {
    if (path.basename(String(src)) === "backup") throw Object.assign(new Error("EIO"), { code: "EIO" });
    return rename(src, dst);
  });
  syncBuiltinESMExports();
  const backup = await apply();
  expect(backup).toMatch(/^\.pressmake\/restore-\w+\/backup$/);
  expect(await workspaceRecoveryPaths(live)).toContain(path.posix.dirname(backup!));
  expect(await readFile(path.join(live, backup!, "src/main.ts"), "utf8")).toBe("prev");
  expect(await readFile(file, "utf8")).toBe("next");
});

it("stops before publication when the sole latest entry exhausts the admitted byte budget", async () => {
  const { file, apply } = await versions();
  const marker = path.join(live, ".pressmake/previous-workspaces/1073741824-existing");
  await mkdir(marker, { recursive: true });
  await writeFile(path.join(marker, "old"), "keep");
  const before = vi.fn(async () => {});
  await expect(apply(before)).rejects.toThrow(/storage is full/);
  expect(before).not.toHaveBeenCalled();
  expect(await readFile(file, "utf8")).toBe("prev");
  expect(await readFile(path.join(marker, "old"), "utf8")).toBe("keep");
});

it.each([1048575, 1048576, 1048577])("reuses proved paths at %i bytes without linking history to current or sealed files", async size => {
  const asset = path.join(live, "src/asset.bin");
  await writeFile(asset, Buffer.alloc(size - 4, 13));
  const initial = await fs.stat(asset, { bigint: true });
  const { file, apply, next } = await versions();
  const old = await open(file, "r+");
  const previous = await old.stat({ bigint: true });
  try {
    expect(await apply()).toBeUndefined();
    await store.restoreSource(next.sourceRev, live, {
      expectedDisplacedSourceRev: next.sourceRev,
      beforeApply: () => store.verifyWorkspaceMatchesSourceRev(live, next.sourceRev),
    });
    await old.writeFile("late");
    await old.sync();
  } finally { await old.close(); }
  const history = path.join(live, ".pressmake/previous-workspaces");
  const names = await readdir(history);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^4096-/);
  const saved = path.join(history, names[0]!, "src/main.ts");
  expect(await fs.stat(saved, { bigint: true })).toMatchObject({ dev: previous.dev, ino: previous.ino, nlink: 1n });
  expect(await readFile(saved, "utf8")).toBe("late");
  expect(await fs.stat(asset, { bigint: true })).toMatchObject({ ino: initial.ino });
  await store.verifyWorkspaceMatchesSourceRev(live, next.sourceRev);
  await store.verifySealedSource(next.sourceRev);
});

it("retains file-to-directory and directory-to-file changes beside a shared file", async () => {
  const shared = path.join(live, "src/unchanged");
  const type = path.join(live, "src/item");
  await writeFile(shared, "same");
  await writeFile(type, "leaf");
  const ino = (await fs.stat(shared, { bigint: true })).ino;
  const leaf = await store.snapshotSource(live);
  await rm(type);
  await mkdir(type);
  await writeFile(path.join(type, "child"), "nested");
  const tree = await store.snapshotSource(live);
  for (const [from, to] of [[tree, leaf], [leaf, tree]] as const) {
    expect(await store.restoreSource(to.sourceRev, live, {
      expectedDisplacedSourceRev: from.sourceRev,
      beforeApply: () => store.verifyWorkspaceMatchesSourceRev(live, from.sourceRev),
    })).toBeUndefined();
    await store.verifyWorkspaceMatchesSourceRev(live, to.sourceRev);
    expect((await fs.stat(shared, { bigint: true })).ino).toBe(ino);
  }
  const history = path.join(live, ".pressmake/previous-workspaces");
  const saved = await Promise.all((await readdir(history)).map(async key => {
    const file = path.join(history, key, "src/item");
    return readFile((await fs.stat(file)).isDirectory() ? path.join(file, "child") : file, "utf8");
  }));
  expect(saved.sort()).toEqual(["leaf", "nested"]);
});

it("reports separate ordinary files, exceptional transactions and the remaining budget", async () => {
  const { apply } = await versions();
  await apply();
  const meta = path.join(live, ".pressmake");
  const interrupted = path.join(meta, "restore-abcdef", "work");
  await mkdir(interrupted, { recursive: true });
  await writeFile(path.join(interrupted, "mine"), "not charged");
  await mkdir(path.join(meta, "previous-workspaces", "1073733632-1000000000000-prior"));
  const info = await workspaceRecoveryInventory(live);
  expect(info.records).toHaveLength(3);
  expect(info.records.find(item => item.kind === "transaction")).toMatchObject({
    path: ".pressmake/restore-abcdef", logicalBytes: 11, files: 1, incomplete: false,
  });
  expect(info.capacity.find(item => item.kind === "workspace")).toMatchObject({
    remainingBytes: 4096, remainingEntries: 4094, nearLimit: true, full: false,
  });
  expect(info.capacity.find(item => item.kind === "config")).toMatchObject({ count: 0, full: false });
});

it("charges a single-file archive only when its original is present, with or without the related transaction", async () => {
  const transaction = ".pressmake/restore-abcdef";
  const original = path.join(live, transaction, "backup/src/main.ts");
  await mkdir(path.dirname(original), { recursive: true });
  await writeFile(original, "original");
  const { dev, ino } = await stat(original, { bigint: true });
  const archive = ".pressmake/previous-workspaces/" +
    `4096-1000000000000-00000000-0000-4000-8000-000000000000-restore-abcdef-${dev}-${ino}`;
  const saved = path.join(live, archive, "src/main.ts");
  await mkdir(path.dirname(saved), { recursive: true });

  const pending = await workspaceRecoveryInventory(live);
  expect(pending.capacity[0]).toMatchObject({ count: 0, admittedBytes: 0 });
  expect(pending.records).toContainEqual(expect.objectContaining({ path: archive, kind: "transaction", relatedPath: transaction }));

  const reviewed = path.join(root, "reviewed-restore");
  await rename(path.join(live, transaction), reviewed);
  const parkedOriginal = path.join(reviewed, "backup/src/main.ts");
  for (const files of [0, 1]) {
    if (files) await writeFile(path.join(live, archive, "note.txt"), "keep");
    const unpaired = await workspaceRecoveryInventory(live);
    expect(unpaired.capacity[0]).toMatchObject({ count: 0, admittedBytes: 0 });
    expect(unpaired.records).toContainEqual({
      path: archive, kind: "transaction", files, incomplete: false,
      logicalBytes: files ? 4 : 0, allocatedBytes: expect.any(Number),
    });
    expect(await workspaceRecoveryInventory(live)).toEqual(unpaired);
    expect(await readFile(parkedOriginal, "utf8")).toBe("original");
  }

  await rename(parkedOriginal, saved);
  await rename(reviewed, path.join(live, transaction));
  const complete = await workspaceRecoveryInventory(live);
  expect(complete.capacity[0]).toMatchObject({ count: 1, admittedBytes: 4096 });
  expect(complete.records).toContainEqual(expect.objectContaining({
    path: archive, kind: "workspace", relatedPath: transaction, files: 2, admittedBytes: 4096,
  }));
  await rename(path.join(live, transaction), reviewed);
  const reopened = await workspaceRecoveryInventory(live);
  expect(reopened.capacity).toEqual(complete.capacity);
  expect(reopened.records).toHaveLength(1);
  expect(reopened.records[0]).toMatchObject({ path: archive, kind: "workspace", admittedBytes: 4096, files: 2 });
  expect(reopened.records[0]!.relatedPath).toBeUndefined();
  expect(await workspaceRecoveryInventory(live)).toEqual(reopened);
  expect(await readFile(saved, "utf8")).toBe("original");
  expect(await readFile(path.join(live, archive, "note.txt"), "utf8")).toBe("keep");
});

it.each([false, true])("keeps partial history discoverable and charges only confirmed originals: landed=%s", async landed => {
  const meta = path.join(live, ".pressmake");
  const transaction = ".pressmake/restore-abcdef";
  const source = path.join(live, transaction, "backup/src/main.ts");
  await mkdir(path.dirname(source), { recursive: true });
  await writeFile(source, "original");
  await writeFile(path.join(live, transaction, "note.txt"), "old transaction");
  const { dev, ino } = await stat(source, { bigint: true });
  const archive = ".pressmake/previous-workspaces/" +
    `4096-1000000000000-00000000-0000-4000-8000-000000000000-restore-abcdef-${dev}-${ino}`;
  const unknown = archive + "/unknown";
  const saved = path.join(live, archive, "src/main.ts");
  await mkdir(path.dirname(saved), { recursive: true });
  await mkdir(path.join(live, unknown));
  await writeFile(path.join(live, unknown, "note.txt"), "keep unknown");
  if (landed) await rename(source, saved);

  const olderBytes = 1024 ** 3 - 4096;
  const older = `.pressmake/previous-workspaces/${olderBytes}-1000000000000-11111111-1111-4111-8111-111111111111-restore-qrstuv`;
  const independent = ".pressmake/restore-ghijkl";
  for (const relative of [older, independent]) {
    await mkdir(path.join(live, relative), { recursive: true });
    await writeFile(path.join(live, relative, "note.txt"), relative);
  }
  // Keep deterministic mtime ordering across coarse-clock filesystems: `older` is the latest entry.
  const tBase = new Date("2026-01-01T00:00:00.000Z");
  const tLater = new Date("2026-01-01T00:01:00.000Z");
  await utimes(path.join(live, archive), tBase, tBase);
  await utimes(path.join(live, older), tLater, tLater);
  const list = fs.readdir;
  const txnBackup = transaction + "/backup";
  const denied = new Set([unknown, txnBackup].map(file => path.join(live, file)));
  vi.spyOn(fs, "readdir").mockImplementation(async (file, options) => {
    if (typeof file === "string" && denied.has(file)) {
      throw Object.assign(new Error("fixture cannot enumerate " + file), { code: "EACCES" });
    }
    return list(file, options);
  });
  syncBuiltinESMExports();

  const expectedCapacity = {
    count: landed ? 2 : 1, admittedBytes: landed ? 1024 ** 3 : olderBytes,
    remainingBytes: landed ? 0 : 4096, full: landed, incompletePaths: [unknown],
  };
  const check = async () => {
    expect((await projectHistoryCapacity(live))[0]).toMatchObject(expectedCapacity);
    const admission = checkHistoryCapacity(meta, "workspace", 4096);
    if (landed) await expect(admission).rejects.toMatchObject({ code: "HISTORY_CAPACITY", remainingBytes: 0 });
    else await expect(admission).resolves.toBe(4096);
    const info = await workspaceRecoveryInventory(live);
    expect(info.capacity[0]).toMatchObject(expectedCapacity);
    expect(info.records).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: older, kind: "workspace", admittedBytes: olderBytes, files: 1 }),
      expect.objectContaining({ path: independent, kind: "transaction", files: 1, incomplete: false }),
    ]));
    const item = info.records.find(record => record.path === archive);
    expect(item).toMatchObject({
      kind: landed ? "workspace" : "transaction", files: landed ? 1 : 0,
      incomplete: true, incompletePaths: [unknown],
    });
    expect(item!.admittedBytes).toBe(landed ? 4096 : undefined);
    return { info, item };
  };
  const { info, item } = await check();
  expect(item!.relatedPath).toBe(transaction);
  expect(info.records).toContainEqual(expect.objectContaining({
    path: transaction, kind: "transaction", files: 1, incompletePaths: [txnBackup],
  }));

  const reviewed = path.join(root, "reviewed");
  await rename(path.join(live, transaction), reviewed);
  const reopened = await check();
  expect(reopened.item!.relatedPath).toBeUndefined();
  expect((await check()).info).toEqual(reopened.info);
  expect(await stat(landed ? saved : path.join(reviewed, "backup/src/main.ts"), { bigint: true })).toMatchObject({ dev, ino });
  expect(await readFile(path.join(live, unknown, "note.txt"), "utf8")).toBe("keep unknown");
  expect(await readFile(path.join(live, older, "note.txt"), "utf8")).toBe(older);

  const archiveRoot = path.join(live, archive);
  denied.add(archiveRoot);
  await expect(checkHistoryCapacity(meta, "workspace", 4096)).rejects.toMatchObject({
    code: "EACCES", message: "fixture cannot enumerate " + archiveRoot,
  });
  const restricted = await workspaceRecoveryInventory(live);
  expect(restricted.capacity[0]).toMatchObject({ count: 1, admittedBytes: olderBytes, incompletePaths: [archive] });
  expect(restricted.records).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: archive, kind: "transaction", incompletePaths: [archive] }),
    expect.objectContaining({ path: older, kind: "workspace", admittedBytes: olderBytes }),
    expect.objectContaining({ path: independent, kind: "transaction", files: 1 }),
  ]));
});

it("LRU-evicts oldest workspace archives below 80% safe watermark on byte capacity without deleting newest or active entries", async () => {
  const meta = path.join(live, ".pressmake");
  const historyDir = path.join(meta, "previous-workspaces");
  await mkdir(historyDir, { recursive: true });
  const mib = 1024 * 1024;
  const chunk = 260 * mib;

  // Create an active restore transaction whose archive has the oldest mtime (must remain protected).
  const activeTxn = "restore-abc123";
  await mkdir(path.join(meta, activeTxn), { recursive: true });
  const activeArchive = `${chunk}-1700000000000-00000000-0000-4000-8000-000000000000-${activeTxn}`;
  const old1 = `${chunk}-1700000001000-11111111-1111-4111-8111-111111111111-restore-old001`;
  const old2 = `${chunk}-1700000002000-22222222-2222-4222-8222-222222222222-restore-old002`;
  const newest = `${chunk}-1700000003000-33333333-3333-4333-8333-333333333333-restore-new003`;

  const ordered = [activeArchive, old1, old2, newest] as const;
  for (let i = 0; i < ordered.length; i++) {
    const dir = path.join(historyDir, ordered[i]!);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "marker.txt"), ordered[i]!);
    const t = new Date(1_700_000_000_000 + i * 60_000);
    await utimes(dir, t, t);
  }

  // Total is 4 * 260 MiB = 1040 MiB (> 1 GiB). Requesting 100 MiB must evict old1 & old2
  // until remaining + 100 MiB <= 80% of 1 GiB (819.2 MiB), preserving activeArchive and newest.
  const charge = await checkHistoryCapacity(meta, "workspace", 100 * mib);
  expect(charge).toBe(100 * mib);

  const surviving = (await readdir(historyDir)).sort();
  expect(surviving).toEqual([activeArchive, newest].sort());
  const [wsCap] = await projectHistoryCapacity(live);
  expect(wsCap!.admittedBytes + charge).toBeLessThanOrEqual(Math.floor(1024 ** 3 * 0.8));
});

it("proactively LRU-evicts oldest workspace history when approaching capacity (>=90%) down to <=80%", async () => {
  const meta = path.join(live, ".pressmake");
  const historyDir = path.join(meta, "previous-workspaces");
  await mkdir(historyDir, { recursive: true });
  const mib = 1024 * 1024;
  const chunk = 240 * mib; // 4 * 240 MiB = 960 MiB (93.75% -> nearLimit)
  const names = [
    `${chunk}-1700000001000-a`,
    `${chunk}-1700000002000-b`,
    `${chunk}-1700000003000-c`,
    `${chunk}-1700000004000-d`,
  ] as const;
  for (let i = 0; i < names.length; i++) {
    const dir = path.join(historyDir, names[i]!);
    await mkdir(dir, { recursive: true });
    const t = new Date(1_700_000_000_000 + i * 60_000);
    await utimes(dir, t, t);
  }

  await expect(checkHistoryCapacity(meta, "workspace", 4096)).resolves.toBe(4096);
  const surviving = (await readdir(historyDir)).sort();
  // Evicting oldest entry drops 960 MiB -> 720 MiB (<= 819.2 MiB = 80% safe watermark).
  expect(surviving).toEqual([names[1], names[2], names[3]].sort());
});

it("LRU-evicts oldest previous-configs entries while protecting mirror-pending reservation and newest entry", async () => {
  const sessionDir = path.join(live, ".pressmake", "creator-session");
  const configDir = path.join(sessionDir, "previous-configs");
  await mkdir(configDir, { recursive: true });
  const mib = 1024 * 1024;
  const chunk = 35 * mib; // 4 * 35 MiB = 140 MiB > 128 MiB limit

  const reserved = `${chunk}-1700000000000-reserved.json`;
  const old1 = `${chunk}-1700000001000-old1.json`;
  const old2 = `${chunk}-1700000002000-old2.json`;
  const newest = `${chunk}-1700000003000-newest.json`;

  await mkdir(path.join(sessionDir, "mirror-pending"), { recursive: true });
  await writeFile(
    path.join(sessionDir, "mirror-pending", "intent.json"),
    JSON.stringify({ reservation: { name: reserved, charge: chunk } }),
    "utf8",
  );

  const ordered = [reserved, old1, old2, newest] as const;
  for (let i = 0; i < ordered.length; i++) {
    const file = path.join(configDir, ordered[i]!);
    await writeFile(file, "{}", "utf8");
    const t = new Date(1_700_000_000_000 + i * 60_000);
    await utimes(file, t, t);
  }

  await expect(checkHistoryCapacity(sessionDir, "config", 10 * mib)).resolves.toBe(10 * mib);
  const surviving = (await readdir(configDir)).sort();
  expect(surviving).toEqual([reserved, newest].sort());
});

it("LRU-evicts oldest workspace history entries down to <=80% when hitting the 4096 entry count ceiling", async () => {
  const meta = path.join(live, ".pressmake");
  const historyDir = path.join(meta, "previous-workspaces");
  await mkdir(historyDir, { recursive: true });

  const total = 4096;
  const baseMs = 1_700_000_000_000;
  // Create 4096 zero-byte directory markers with deterministic increasing timestamps in name & mtime.
  const batchSize = 128;
  for (let start = 0; start < total; start += batchSize) {
    await Promise.all(
      Array.from({ length: Math.min(batchSize, total - start) }, async (_, offset) => {
        const i = start + offset;
        const name = `4096-${baseMs + i * 1000}-${String(i).padStart(4, "0")}`;
        const dir = path.join(historyDir, name);
        await mkdir(dir);
        const t = new Date(baseMs + i * 1000);
        await utimes(dir, t, t);
      }),
    );
  }

  await expect(checkHistoryCapacity(meta, "workspace", 4096)).resolves.toBe(4096);
  const surviving = (await readdir(historyDir)).sort();
  const targetCount = Math.floor(4096 * 0.8);
  expect(surviving.length + 1).toBeLessThanOrEqual(targetCount);
  expect(surviving).toContain(`4096-${baseMs + (total - 1) * 1000}-${String(total - 1).padStart(4, "0")}`);
  expect(surviving).not.toContain(`4096-${baseMs}-0000`);
});

it("rejects a single oversized snapshot above max capacity without evicting existing history", async () => {
  const meta = path.join(live, ".pressmake");
  const historyDir = path.join(meta, "previous-workspaces");
  await mkdir(historyDir, { recursive: true });
  const existing1 = path.join(historyDir, "4096-1700000000000-keep1");
  const existing2 = path.join(historyDir, "4096-1700000001000-keep2");
  await mkdir(existing1);
  await mkdir(existing2);

  await expect(checkHistoryCapacity(meta, "workspace", 1024 ** 3 + 4096)).rejects.toMatchObject({
    code: "HISTORY_CAPACITY",
  });
  expect((await readdir(historyDir)).sort()).toEqual([
    "4096-1700000000000-keep1",
    "4096-1700000001000-keep2",
  ]);
});
