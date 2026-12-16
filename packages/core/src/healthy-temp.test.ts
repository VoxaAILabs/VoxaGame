import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createTempWorkspace, healthyTempRoot, resolveHealthyTempDir } from "./healthy-temp.js";
import { buildIsolatedBlenderEnv } from "./blender-sandbox.js";

it("rejects stale, non-private, linked and unwritable parents without resurrecting them", async () => {
  const requested = await mkdtemp(path.join(os.tmpdir(), "pm-temp-test-"));
  const root = await realpath(requested);
  const parent = path.join(root, "parent");
  const prior = process.env.TMPDIR;
  try {
    await mkdir(parent, { mode: 0o700 });
    process.env.TMPDIR = parent;
    expect(healthyTempRoot(parent, true)).toBe(parent);
    expect(healthyTempRoot(".")).toBeUndefined();
    const link = path.join(root, "link");
    await symlink(parent, link, process.platform === "win32" ? "junction" : "dir");
    expect(healthyTempRoot(link)).toBeUndefined();
    if (process.platform === "win32") {
      // Hosted runners may supply an 8.3 alias (RUNNER~1) even for a private parent.
      if (requested.toLowerCase() !== root.toLowerCase()) {
        expect(healthyTempRoot(path.join(requested, "parent"), true)).toBeUndefined();
      }
    } else {
      await chmod(parent, 0o777);
      expect(healthyTempRoot(parent)).toBeUndefined();
      await chmod(parent, 0o500);
      if (process.getuid?.() !== 0) expect(healthyTempRoot(parent)).toBeUndefined();
      await chmod(parent, 0o700);
    }
    await rm(parent, { recursive: true });
    const work = await Promise.all(Array.from({ length: 3 }, () => createTempWorkspace("pm-race-")));
    expect(new Set(work).size).toBe(work.length);
    await Promise.all(work.map(dir => rm(dir, { recursive: true })));
    expect(await readdir(root)).not.toContain("parent");
    await writeFile(parent, "file");
    expect(resolveHealthyTempDir()).not.toBe(parent);
    expect(() => buildIsolatedBlenderEnv({ scratchDir: root, outputDir: root, extra: { TMPDIR: "/tmp" } })).toThrow();
  } finally {
    if (prior === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prior;
    await rm(root, { recursive: true, force: true });
  }
});
