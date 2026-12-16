import fs, { open, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { encodePngRgba, listChangedSourceEntries } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { computeTrackedSourceDigest, readOwnedSlotFiles, sha256Hex, SLOT_CUSTODY_FILE } from "@pressmake/protocol/node";
import { exportSealedArtifactToZip, extractZipEntries, verifyItchHtml5Zip } from "../zip-export.js";
import { openSlotFixture } from "./asset-slot-test-project.js";

type Project = Awaited<ReturnType<typeof openSlotFixture>>;
const projects: Project[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const p of projects.splice(0)) {
    p.media.close();
    await rm(p.root, { recursive: true, force: true });
  }
});

function image(large: boolean, seed: number) {
  const width = large ? 960 : 192, height = large ? 640 : 128;
  const rgba = Uint8Array.from({ length: width * height * 4 }, (_, i) => {
    if (i % 4 === 3) return 255;
    if (!large) return (i * 41 + seed) % 251;
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed & 255;
  });
  return encodePngRgba({ width, height, rgba });
}

async function fixture(large: boolean) {
  const p = await openSlotFixture("phaser-2d", "pixel-dash");
  projects.push(p);
  const art = image(large, 3);
  const author = "assets/author.png";
  await writeFile(path.join(p.project, author), art);
  const old = await p.adopt("hero-fox", art);
  const current = await p.adopt("hero-fox", image(false, 5));
  const full = (await p.store.snapshotSource(p.project)).sourceRev;
  const sealed = await p.store.verifySealedSource(full);
  expect(sealed.files.reduce((sum, file) => sum + file.bytes, 0) >= 1048576).toBe(large);
  expect(sealed.ownedSlotVersions).toHaveLength(2);
  return { p, full, old, current, art, author, file: path.join(p.project, old.adoptedPath) };
}

async function sameBytesNewInode(file: string, art: Buffer) {
  await writeFile(file + ".copy", art);
  await rename(file + ".copy", file);
}

async function restore(p: Project, from: string, to: string, published?: string) {
  const guard = () => p.store.verifyWorkspaceMatchesSourceRev(p.project, from);
  await guard();
  const plan = published ? { publishedSourceRev: published } :
    { admission: await p.store.admitWorkspaceHistory(p.project, from, to) };
  expect(await p.store.restoreSource(to, p.project, {
    ...plan, expectedDisplacedSourceRev: from, beforeApply: guard,
  })).toBeUndefined();
  expect(await computeTrackedSourceDigest(p.project)).toBe(to);
  await p.store.verifyWorkspaceMatchesSourceRev(p.project, to);
}

for (const large of [false, true]) {
  it("restores both custody directions and distributes only authorized versions, large=" + large, async () => {
    const { p, full, old, current, art, author, file } = await fixture(large);
    const authorIno = (await stat(path.join(p.project, author), { bigint: true })).ino;
    await sameBytesNewInode(file, art);
    const unowned = (await p.store.snapshotSource(p.project)).sourceRev;
    expect(listChangedSourceEntries((await p.store.openSourceSnapshot(full)).files,
      (await p.store.openSourceSnapshot(unowned)).files)).toEqual([old.adoptedPath]);
    const checkZip = async (name: string, source: string, owned: boolean) => {
      const artifact = await new Phaser2DEngineAdapter().build(p.project, path.join(p.root, name), { timeoutMs: 30_000 });
      expect(artifact.builtFromSourceRev).toBe(source);
      const output = path.join(p.root, name + ".zip");
      await exportSealedArtifactToZip(artifact, output);
      const bytes = await readFile(output);
      const entries = extractZipEntries(bytes);
      expect(verifyItchHtml5Zip(bytes).fileCount).toBe(entries.size);
      expect(sha256Hex(entries.get(author)!)).toBe(old.contentHash);
      expect(sha256Hex(entries.get(current.adoptedPath)!)).toBe(current.contentHash);
      expect(entries.has(old.adoptedPath)).toBe(!owned);
      if (!owned) expect(sha256Hex(entries.get(old.adoptedPath)!)).toBe(old.contentHash);
      expect((await stat(path.join(p.project, author), { bigint: true })).ino).toBe(authorIno);
      expect(sha256Hex(await readFile(file))).toBe(old.contentHash);
      console.log("ARCHIVE", JSON.stringify({ name, large, source, members: entries.size, zip: sha256Hex(bytes),
        old: old.adoptedPath, oldPresent: entries.has(old.adoptedPath), author: old.contentHash, current: current.contentHash }));
    };
    const before = await stat(file, { bigint: true });
    await restore(p, unowned, full);
    const managed = await stat(file, { bigint: true });
    expect(managed.nlink).toBe(1n);
    expect(managed.ino).not.toBe(before.ino);
    await checkZip("managed", full, true);
    await restore(p, full, full);
    expect((await stat(file, { bigint: true })).ino).toBe(managed.ino);
    await restore(p, full, unowned);
    const released = await stat(file, { bigint: true });
    expect(released.nlink).toBe(1n);
    expect(released.ino).not.toBe(managed.ino);
    await checkZip("author", unowned, false);
    await restore(p, unowned, unowned);
    expect((await stat(file, { bigint: true })).ino).toBe(released.ino);
    // A manual import matches the live bytes but differs from the published custody.
    await restore(p, unowned, unowned, full);
    expect((await stat(file, { bigint: true })).ino).not.toBe(released.ino);
    const history = path.join(p.project, ".pressmake/previous-workspaces");
    const names = await readdir(history);
    expect(names).toHaveLength(3);
    const inodes: bigint[] = [];
    for (const name of names) {
      expect(Number(name.split("-")[0])).toBe(Math.max(4096, art.length));
      const saved = path.join(history, name, old.adoptedPath);
      expect(sha256Hex(await readFile(saved))).toBe(old.contentHash);
      inodes.push((await stat(saved, { bigint: true })).ino);
    }
    expect(new Set(inodes)).toEqual(new Set([before.ino, managed.ino, released.ino]));
  });

  it("never attributes one slot's receipt to a second slot with identical pixels, large=" + large, async () => {
    const { p, full, old, file, art } = await fixture(large);
    const other = await p.adopt("hero-fox-idle-1", art);
    expect(old.contentHash).toBe(other.contentHash);
    expect(old.adoptedPath).not.toBe(other.adoptedPath);
    const owned = (await p.store.snapshotSource(p.project)).sourceRev;
    const records = await readOwnedSlotFiles(p.project);
    const wrong = records.map(r => r.path === old.adoptedPath ? { ...r, slotId: "hero-fox-idle-1" } : r);
    await writeFile(path.join(p.project, ".pressmake", SLOT_CUSTODY_FILE), JSON.stringify(wrong));
    const invalid = (await p.store.snapshotSource(p.project)).sourceRev;
    expect(invalid).not.toBe(owned);
    await restore(p, invalid, owned);
    expect((await readOwnedSlotFiles(p.project)).find(r => r.path === old.adoptedPath)?.slotId).toBe("hero-fox");
    await restore(p, owned, invalid);
    expect((await readOwnedSlotFiles(p.project)).some(r => r.path === old.adoptedPath)).toBe(false);
    expect(sha256Hex(await readFile(file))).toBe(other.contentHash);
    expect(sha256Hex(await readFile(path.join(p.project, other.adoptedPath)))).toBe(old.contentHash);
    await restore(p, invalid, full);
    await restore(p, full, owned);
    expect((await p.manifest()).slots.find(s => s.slotId === "hero-fox-idle-1")?.adoptedHash).toBe(old.contentHash);
    expect((await readOwnedSlotFiles(p.project)).some(r => r.path === other.adoptedPath)).toBe(false);
  });
}

it("charges a custody-only change before rollback or manual publication, without evicting history", async () => {
  const { p, full, file, art } = await fixture(false);
  await sameBytesNewInode(file, art);
  const before = (await p.store.snapshotSource(p.project)).sourceRev;
  const inode = (await stat(file, { bigint: true })).ino;
  // Same tiny admission marker as recovery-files.test.ts. No real disk exhaustion.
  const marker = path.join(p.project, ".pressmake/previous-workspaces/1073741824-existing");
  await mkdir(marker, { recursive: true });
  await writeFile(path.join(marker, "old"), "keep");
  await expect(p.store.preflightRollback(p.project, before, full)).rejects.toMatchObject({ code: "HISTORY_CAPACITY" });
  await expect(p.store.admitWorkspaceHistory(p.project, before, full)).rejects.toMatchObject({ code: "HISTORY_CAPACITY" });
  await expect(p.store.snapshotSource(p.project, undefined, {
    workspaceDir: p.project, publishedSourceRev: full,
  })).rejects.toMatchObject({ code: "HISTORY_CAPACITY" });
  const beforeApply = vi.fn(async () => {});
  await expect(p.store.restoreSource(full, p.project, {
    beforeApply, expectedDisplacedSourceRev: before,
  })).rejects.toMatchObject({ code: "HISTORY_CAPACITY" });
  expect(beforeApply).not.toHaveBeenCalled();
  expect(await readFile(path.join(marker, "old"), "utf8")).toBe("keep");
  expect((await stat(file, { bigint: true })).ino).toBe(inode);
  await p.store.verifyWorkspaceMatchesSourceRev(p.project, before);
  await p.store.verifySealedSource(full);
});

it("preserves the original and rebinds only the exclusive rollback copy on verification failure", async () => {
  const { p, full, old, current, file } = await fixture(false);
  const b = path.join(p.project, current.adoptedPath);
  await sameBytesNewInode(file, await readFile(file));
  const swapped = (await p.store.snapshotSource(p.project)).sourceRev;
  await p.store.restoreSource(full, p.project);
  await sameBytesNewInode(b, await readFile(b));
  const before = (await p.store.snapshotSource(p.project)).sourceRev;
  const ino = (await stat(b, { bigint: true })).ino;
  const originalManaged = await stat(file, { bigint: true });
  const original = p.store.verifyWorkspaceMatchesSourceRev.bind(p.store);
  const verify = vi.spyOn(p.store, "verifyWorkspaceMatchesSourceRev").mockImplementation(async (dir, rev) => {
    await original(dir, rev);
    if (dir === p.project && rev === swapped) throw new Error("injected final verification failure");
  });
  await expect(p.store.restoreSource(swapped, p.project, {
    expectedDisplacedSourceRev: before, beforeApply: () => original(p.project, before),
  })).rejects.toThrow(/Restore interrupted/);
  verify.mockRestore();
  await original(p.project, before);
  expect((await stat(b, { bigint: true })).ino).not.toBe(ino);
  expect((await stat(file, { bigint: true })).ino).not.toBe(originalManaged.ino);
  expect((await stat(file)).nlink).toBe(1);
  expect((await stat(b)).nlink).toBe(1);
  expect((await readOwnedSlotFiles(p.project)).map(r => r.path)).toEqual([old.adoptedPath]);
  expect(sha256Hex(await readFile(file))).toBe(old.contentHash);
  const meta = path.join(p.project, ".pressmake");
  const recovery = (await readdir(meta)).find(n => n.startsWith("restore-"));
  expect(recovery).toBeDefined();
  const saved = (name: string) => path.join(meta, recovery!, "backup", name);
  expect(await stat(saved(current.adoptedPath), { bigint: true })).toMatchObject({ ino, nlink: 1n });
  expect(await stat(saved(old.adoptedPath), { bigint: true })).toMatchObject({ ino: originalManaged.ino, nlink: 1n });
  await writeFile(saved(old.adoptedPath), "editor writes again");
  await original(p.project, before);
  expect(sha256Hex(await readFile(file))).toBe(old.contentHash);
  expect(sha256Hex(await readFile(path.join(meta, recovery!, "work", current.adoptedPath)))).toBe(current.contentHash);
});

it("preserves late writes on the displaced author's handle without sharing the managed texture", async () => {
  const { p, full, old, file, art } = await fixture(false);
  await sameBytesNewInode(file, art);
  const before = (await p.store.snapshotSource(p.project)).sourceRev;
  const live = await open(file, "r+");
  try {
    const author = await live.stat({ bigint: true });
    const link = vi.spyOn(fs, "link");
    syncBuiltinESMExports();
    await restore(p, before, full);
    expect(link.mock.calls.some(([, to]) => to === file)).toBe(false);
    expect((await stat(file)).nlink).toBe(1);
    await live.writeFile("late author write");
    await live.sync();
    const history = path.join(p.project, ".pressmake/previous-workspaces");
    const names = await readdir(history);
    expect(names).toHaveLength(1);
    const saved = path.join(history, names[0]!, old.adoptedPath);
    expect(await stat(saved, { bigint: true })).toMatchObject({ ino: author.ino, nlink: 1n });
    expect((await readFile(saved)).subarray(0, 17).toString()).toBe("late author write");
    expect(sha256Hex(await readFile(file))).toBe(old.contentHash);
    await p.store.verifyWorkspaceMatchesSourceRev(p.project, full);
    await p.store.verifySealedSource(full);
    await p.store.verifySealedSource(before);
  } finally { await live.close(); }
});

it("never certifies an identical author replacement between exclusive copy and binding", async () => {
  const { p, full, old, file, art } = await fixture(false);
  await sameBytesNewInode(file, art);
  const before = (await p.store.snapshotSource(p.project)).sourceRev;
  let author: bigint | undefined;
  // The private name has already moved. Save before the new proof is bound.
  const remove = fs.rmdir;
  vi.spyOn(fs, "rmdir").mockImplementation(async (name, options) => {
    if (String(name).endsWith(path.join("work", path.dirname(old.adoptedPath))) && !author) {
      await sameBytesNewInode(file, art);
      author = (await stat(file, { bigint: true })).ino;
    }
    return remove(name, options);
  });
  syncBuiltinESMExports();
  await expect(p.store.restoreSource(full, p.project, {
    expectedDisplacedSourceRev: before,
    beforeApply: () => p.store.verifyWorkspaceMatchesSourceRev(p.project, before),
  })).rejects.toThrow(/Restore interrupted/);
  expect(author).toBeDefined();
  await p.store.verifyWorkspaceMatchesSourceRev(p.project, before);
  expect((await readOwnedSlotFiles(p.project)).some(x => x.path === old.adoptedPath)).toBe(false);
  const meta = path.join(p.project, ".pressmake");
  const recovery = (await readdir(meta)).find(n => n.startsWith("restore-"));
  const retained = path.join(meta, recovery!, "work", old.adoptedPath);
  expect((await stat(retained, { bigint: true })).ino).toBe(author);
  expect(sha256Hex(await readFile(retained))).toBe(old.contentHash);
});

it.each([false, true])("archives an open author's texture on directory denial, extra file=%s", async extra => {
  const { p, full, old, file, art } = await fixture(false);
  await sameBytesNewInode(file, art);
  const before = await p.store.snapshotSource(p.project);
  const editor = await open(file, "r+");
  try {
    const identity = await editor.stat({ bigint: true });
    const move = fs.rename;
    let denied = false;
    vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
      if (path.basename(String(a)) === "backup" &&
          (await stat(path.join(String(a), old.adoptedPath), { bigint: true })).ino === identity.ino) {
        if (!denied && extra) await fs.writeFile(path.join(String(a), "note.txt"), "keep", { flag: "wx" });
        denied = true;
        throw Object.assign(new Error("open descendant"), { code: "EPERM" });
      }
      return move(a, b);
    });
    syncBuiltinESMExports();
    const admission = await p.store.admitWorkspaceHistory(p.project, before.sourceRev, full);
    const retained = await p.store.restoreSource(full, p.project, {
      admission, expectedDisplacedSourceRev: before.sourceRev,
      beforeApply: () => p.store.verifyWorkspaceMatchesSourceRev(p.project, before.sourceRev),
    });
    expect(denied).toBe(true);
    const history = path.join(p.project, ".pressmake/previous-workspaces");
    const names = await readdir(history);
    expect(names).toHaveLength(extra ? 0 : 1);
    if (extra) {
      expect(retained).toMatch(/^\.pressmake\/restore-\w+\/backup$/);
      expect(await readFile(path.join(p.project, retained!, "note.txt"), "utf8")).toBe("keep");
    } else {
      expect(retained).toBeUndefined();
      expect(names[0]).toMatch(/^4096-/);
    }
    const saved = path.join(extra ? path.join(p.project, retained!) : path.join(history, names[0]!), old.adoptedPath);
    await editor.writeFile("preserved writer");
    await editor.sync();
    expect(await stat(saved, { bigint: true })).toMatchObject({ dev: identity.dev, ino: identity.ino, nlink: 1n });
    expect((await readFile(saved)).subarray(0, 16).toString()).toBe("preserved writer");
    await p.store.verifyWorkspaceMatchesSourceRev(p.project, full);
  } finally { await editor.close(); }
});
