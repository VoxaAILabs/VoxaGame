import fs, { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LocalCasStore } from "./store.js";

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
    await store.restoreSource(target.sourceRev, workspace, {
      expectedDisplacedSourceRev: before.sourceRev,
      beforeApply: () => store.verifyWorkspaceMatchesSourceRev(workspace, before.sourceRev),
    });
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
