import fs, { mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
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
  return { file, apply, next };
}

it("keeps the displaced inode writable after cleanup without duplicating shared assets", async () => {
  const asset = path.join(live, "asset.bin");
  await writeFile(asset, Buffer.alloc(1024 * 1024, 7));
  const ino = (await fs.stat(asset)).ino;
  const { file, apply, next } = await versions();
  const handle = await open(file, "r+");
  try {
    expect(await apply()).toBeUndefined();
    expect(await fs.stat(asset)).toMatchObject({ ino });
    await handle.writeFile("external write after restore returned");
    await handle.sync();
  } finally { await handle.close(); }
  const [rel] = await workspaceRecoveryPaths(live);
  const history = path.join(live, rel!);
  const [name] = await readdir(history);
  expect(await readdir(path.join(history, name!))).toEqual(["src"]);
  expect(await readFile(path.join(history, name!, "src/main.ts"), "utf8")).toBe("external write after restore returned");
  await store.verifyWorkspaceMatchesSourceRev(live, next.sourceRev);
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

it("stops before publication when the admitted byte budget is exhausted, without eviction", async () => {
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
  const initial = await fs.stat(asset);
  const { file, apply, next } = await versions();
  const old = await open(file, "r+");
  const previous = await old.stat();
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
  expect(await fs.stat(saved)).toMatchObject({ dev: previous.dev, ino: previous.ino, nlink: 1 });
  expect(await readFile(saved, "utf8")).toBe("late");
  expect(await fs.stat(asset)).toMatchObject({ ino: initial.ino });
  await store.verifyWorkspaceMatchesSourceRev(live, next.sourceRev);
  await store.verifySealedSource(next.sourceRev);
});

it("retains file-to-directory and directory-to-file changes beside a shared file", async () => {
  const shared = path.join(live, "src/unchanged");
  const type = path.join(live, "src/item");
  await writeFile(shared, "same");
  await writeFile(type, "leaf");
  const ino = (await fs.stat(shared)).ino;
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
    expect((await fs.stat(shared)).ino).toBe(ino);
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
