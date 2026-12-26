import fs, { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LocalCasStore } from "./store.js";
import { openVerifiedRegularFile } from "./sandbox.js";

it("shares only simultaneous ancestor probes and rechecks the tree after opening", async () => {
  const root = await fs.realpath(await mkdtemp(path.join(os.tmpdir(), "workspace-stat-")));
  try {
    const files = Array.from({ length: 8 }, (_, i) => path.join(root, i + ".txt"));
    await Promise.all(files.map(file => writeFile(file, "content")));
    const probe = vi.spyOn(fs, "lstat");
    syncBuiltinESMExports();
    await Promise.all(files.map(async file => (await openVerifiedRegularFile(file)).close()));
    // One same-turn probe before opening. Later checks may overlap or
    // dispatch independently, but they cannot reuse the first result.
    const count = () => probe.mock.calls.filter(([name]) => name === root).length;
    const concurrent = count();
    expect(concurrent).toBeGreaterThan(1);
    expect(concurrent).toBeLessThanOrEqual(1 + files.length);
    await (await openVerifiedRegularFile(files[0]!)).close();
    expect(count()).toBe(concurrent + 2);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects same-size late edits with restored mtime and isolates reused files from both seals", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workspace-reuse-"));
  const workspace = path.join(root, "project");
  const file = path.join(workspace, "main.ts");
  const asset = path.join(workspace, "shared.txt");
  const store = new LocalCasStore(path.join(root, "cas"));
  try {
    await store.init();
    await mkdir(workspace);
    const original = "a".repeat(128 * 1024);
    const modified = "b".repeat(original.length);
    const stamp = new Date(1700000000000);
    await writeFile(asset, original);
    await fs.utimes(asset, stamp, stamp);
    await writeFile(file, "target");
    const target = await store.snapshotSource(workspace);
    await writeFile(file, "before");
    const before = await store.snapshotSource(workspace);
    const apply = () => store.restoreSource(target.sourceRev, workspace, {
      expectedDisplacedSourceRev: before.sourceRev,
      beforeApply: () => store.verifyWorkspaceMatchesSourceRev(workspace, before.sourceRev),
    });
    const change = async () => {
      await writeFile(asset, modified);
      await fs.utimes(asset, stamp, stamp);
      expect((await stat(asset)).mtimeMs).toBe(stamp.getTime());
    };
    await change();
    await expect(apply()).rejects.toThrow(/mutated/);
    expect(await readFile(file, "utf8")).toBe("before");
    expect(await readFile(asset, "utf8")).toBe(modified);
    await writeFile(asset, original);
    await apply();
    expect(await readFile(file, "utf8")).toBe("target");
    expect((await stat(asset)).nlink).toBe(1);
    await change();
    for (const { sourceRev } of [before, target]) {
      await store.verifySealedSource(sourceRev);
      expect(await store.readSourceFile(sourceRev, "shared.txt")).toBe(original);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("installs a single changed file without ever linking a recovery name to it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workspace-copy-"));
  const workspace = path.join(root, "project");
  const file = path.join(workspace, "src/config.json");
  const sibling = path.join(workspace, "src/shared");
  const store = new LocalCasStore(path.join(root, "cas"));
  try {
    await store.init();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(sibling, "same");
    const shared = await stat(sibling, { bigint: true });
    await writeFile(file, "270");
    const target = await store.snapshotSource(workspace);
    await writeFile(file, "350");
    const before = await store.snapshotSource(workspace);
    const link = vi.spyOn(fs, "link");
    syncBuiltinESMExports();
    const stagedFiles: string[] = [];
    await store.restoreSource(target.sourceRev, workspace, {
      expectedDisplacedSourceRev: before.sourceRev,
      beforeApply: async () => {
        const metadata = path.join(workspace, ".pressmake");
        const transaction = (await fs.readdir(metadata)).find(name => name.startsWith("restore-"))!;
        stagedFiles.push(...await fs.readdir(path.join(metadata, transaction, "work", "src")));
        await store.verifyWorkspaceMatchesSourceRev(workspace, before.sourceRev);
      },
    });
    expect(stagedFiles).toEqual(["config.json"]);
    expect(link.mock.calls.filter(([, dest]) => dest === file)).toEqual([]);
    expect(await stat(file)).toMatchObject({ nlink: 1 });
    expect((await stat(sibling, { bigint: true })).ino).toBe(shared.ino);
    expect(await readFile(file, "utf8")).toBe("270");
    await store.verifySealedSource(target.sourceRev);
    await store.verifySealedSource(before.sourceRev);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});
