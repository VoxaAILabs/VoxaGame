import { expect, it, vi } from "vitest";
import { AuthorVfs, digest } from "../../src/author/index.js";
import { patch, scaffold, signal, write } from "./support.js";

function setup() {
  const { manifest, policy, read } = scaffold();
  const vfs = new AuthorVfs(manifest, 1, policy, { read });
  const run = (input: unknown) => vfs.execute(input, { scene: "sky", objects: [] }, signal);
  return { vfs, run, manifest, policy, read };
}
it("indexes legacy edits without a gesture or design and propagates failures of the verified store", async () => {
  const { vfs, manifest, policy } = setup();
  const base = await vfs.projectMap(undefined, signal);
  expect(base?.map?.entries).toContainEqual(expect.objectContaining({ path: "src/main.ts" }));
  expect(base?.metricSlots).toBeUndefined();
  expect(base?.alternativeToTry).toBeUndefined();
  const corrupt = new AuthorVfs(manifest, 1, policy, { read: async () => ({ kind: "file", bytes: new Uint8Array() }) });
  await expect(corrupt.projectMap(undefined, signal)).rejects.toThrow("INVALID_SOURCE");
  await expect(vfs.projectMap(undefined, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
});

it("reads, searches, lists, inspects and creates immutable edits and deletions", async () => {
  const { run, manifest, vfs } = setup();
  expect((await run({ name: "list_dir" })).output).toEqual(["src/", "studio.lock"]);
  expect((await run({ name: "list_dir", path: "src" })).output).toEqual(["config.json", "main.ts"]);
  expect((await run({ name: "search_files", query: "jump" })).output).toEqual([{ path: write.path, offset: 13 }]);
  expect((await run({ name: "read_scene_context" })).output).toEqual({ scene: "sky", objects: [] });
  const { change } = await run({ name: "edit_file", parentRevision: 1, path: write.path, find: "jump", replace: "leap" });
  expect(Buffer.from(change!.blob!.bytes).toString()).toBe("export const leap = 1;");
  expect((await run({ name: "read_file", path: write.path })).output).toEqual({ content: "export const jump = 1;", next: null });
  const deleted = await run({ name: "delete_file", parentRevision: 1, path: write.path });
  expect(vfs.manifest(deleted.change).files).toHaveLength(2);
  expect(vfs.manifest()).toEqual(manifest);
  const tuning = await run(patch);
  expect(tuning.change!.preview).toEqual(patch);
  expect(JSON.parse(Buffer.from(tuning.change!.blob!.bytes).toString()).values).toEqual({ runSpeed: 310 });
  expect(digest(vfs.manifest(tuning.change))).not.toBe(digest(manifest));
});

it("rejects traversal, encoded paths, absolute hosts, aliases and shell access", async () => {
  const { run } = setup();
  for (const path of ["..", "../x.ts", "src/../x.ts", "/etc/passwd", "C:\\windows\\x.ts", "a%2fb.ts",
    "a//b.ts", "a/./b.ts", "a\\b.ts", "x.ts\0", "src/.env", "a/CON.ts", "file:///x.ts", "src/./", "node_modules/p.ts"]) {
    await expect(run({ ...write, path })).rejects.toThrow();
    await expect(run({ name: "read_file", path })).rejects.toThrow();
    await expect(run({ name: "list_dir", path })).rejects.toThrow();
  }
  for (const path of ["src/Main.ts", "SRC/other.ts", "src/main.ts/child.ts", "src/main.ts/foo.json"]) {
    await expect(run({ ...write, path })).rejects.toThrow();
  }
  for (const name of ["bash", "npm", "shell", "run_command", "symlink", "fetch"]) {
    await expect(run({ name, command: "npm install" })).rejects.toThrow("INVALID_TOOL");
  }
  for (const extra of [{ symlink: "/etc" }, { kind: "symlink" }, { mode: 0o120777 }, { command: "bash" }]) {
    await expect(run({ ...write, ...extra })).rejects.toThrow("INVALID_TOOL");
  }
});

it("refuses symlinks and corrupt chunks from restoration before disclosing data", async () => {
  const { manifest, policy, read } = setup();
  const file = manifest.files[0]!;
  const withLink = { ...manifest, files: [{ ...file, symlink: "src/config.json" }, ...manifest.files.slice(1)] };
  expect(() => new AuthorVfs(withLink, 1, policy, { read })).toThrow();
  const link = new AuthorVfs(manifest, 1, policy, {
    read: vi.fn(async () => ({ ...await read(file.digest), kind: "symlink" as "file" })),
  });
  await expect(link.bytes(file.path, signal)).rejects.toThrow("INVALID_SOURCE");
  file.chunks = [{ index: 0, bytes: file.bytes, digest: digest("bad") }];
  const corrupted = new AuthorVfs(manifest, 1, policy, { read });
  await expect(corrupted.bytes(file.path, signal)).rejects.toThrow("INVALID_SOURCE");
});

it("protects the dependency catalog, revision, UTF-8 budgets and tuning allowlist", async () => {
  const { manifest, policy, run, read } = setup();
  await expect(run({ ...patch, key: "constructor" })).rejects.toThrow("INVALID_TOOL");
  await expect(run({ ...patch, value: "wrong" })).rejects.toThrow("INVALID_TOOL");
  for (const value of [true, 312, 490]) await expect(run({ ...patch, value })).rejects.toThrow("INVALID_TUNING");
  await expect(run({ ...patch, path: write.path })).rejects.toThrow("INVALID_SOURCE");
  await expect(run({ ...write, parentRevision: 0 })).rejects.toThrow("REVISION_CONFLICT");
  await expect(run({ ...write, content: "sk-proj-" + "x".repeat(30) })).rejects.toThrow("INVALID_TOOL");
  for (const path of ["package.json", "src/package.json", "vite.config.ts", "pnpm-lock.yaml", "studio.lock"]) {
    await expect(run({ ...write, path })).rejects.toThrow("LOCK_MISMATCH");
    await expect(run({ name: "delete_file", path, parentRevision: 1 })).rejects.toThrow("LOCK_MISMATCH");
  }
  expect(() => new AuthorVfs({ ...manifest, dependencyLock: digest("new-lock") }, 1, policy, { read })).toThrow("LOCK_MISMATCH");
  const bytes = manifest.files.reduce((n, f) => n + f.bytes, 0);
  for (const budget of [{ maxFiles: 3 }, { maxBytes: bytes + 3 }, { maxTextBytes: 3 }]) {
    const limited = new AuthorVfs(manifest, 1, { ...policy, ...budget }, { read });
    await expect(limited.execute({ ...write, path: "src/other.ts", content: "\u00e9\u00e9" }, null, signal))
      .rejects.toThrow("BUDGET_EXCEEDED");
    expect(limited.manifest()).toEqual(manifest);
  }
});
