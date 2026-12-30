import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeReleaseFolder } from "./release-folder.js";

let root: string;
let parent: string;
const name = "game-v1-taptap";
const files = new Map([["game.zip", Buffer.from("zip")], ["store/metadata.json", Buffer.from("{}")]]);
beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), "release-test-"));
  root = join(parent, "exports");
  await mkdir(root);
});
afterEach(async () => { await rm(parent, { recursive: true, force: true }); });

function write(beforeCommit = async () => {}) {
  return writeReleaseFolder(name, files, { authorizedRoot: root, signal: new AbortController().signal, beforeCommit });
}
async function staged() {
  const paths = await readdir(root);
  expect(paths).toHaveLength(1);
  expect(paths[0]).toMatch(/^\.platform-/);
  return join(root, paths[0]!);
}

it("commits the whole directory in one move after all files exist privately", async () => {
  await write(async () => {
    const stage = await staged();
    for (const [file, data] of files) expect(await readFile(join(stage, file))).toEqual(data);
  });
  expect(await readdir(root)).toEqual([name]);
  for (const [file, data] of files) expect(await readFile(join(root, name, file))).toEqual(data);
  await expect(write()).rejects.toThrow("DESTINATION_EXISTS");
});

it("checks actual on-disk SHA-256 including same-size changes and rolls back", async () => {
  await expect(write(async () => writeFile(join(await staged(), "game.zip"), "bad")))
    .rejects.toThrow("VERIFICATION_FAILED");
  expect(await readdir(root)).toEqual([]);
});

it("refuses even a racing empty directory", async () => {
  await expect(write(async () => { await mkdir(join(root, name)); })).rejects.toThrow("DESTINATION_EXISTS");
  expect(await readdir(root)).toEqual([name]);
  expect(await readdir(join(root, name))).toEqual([]);
});

it("rolls back a mid-write error after the ZIP and before the last file", async () => {
  let reads = 0;
  class Fault extends Map<string, Buffer> {
    override get(key: string) {
      if (key.startsWith("store/") && ++reads === 2) throw new Error("mid-write");
      return super.get(key);
    }
  }
  await expect(writeReleaseFolder(name, new Fault(files), {
    authorizedRoot: root, signal: new AbortController().signal, beforeCommit: async () => {},
  })).rejects.toThrow("mid-write");
  expect(await readdir(root)).toEqual([]);
});

it("leaves a substituted inode and unrelated children alone", async () => {
  let stage = "";
  await expect(write(async () => {
    stage = await staged();
    await rename(join(stage, "game.zip"), join(stage, "other"));
    await writeFile(join(stage, "game.zip"), "new");
  })).rejects.toThrow("SECURITY_ERROR");
  expect(await readFile(join(stage, "game.zip"), "utf8")).toBe("new");
  expect(await readdir(stage)).toEqual(["game.zip", "other"]);
});

it("rejects linked roots and directory identity changes", async () => {
  const moved = join(parent, "moved");
  await expect(write(async () => {
    await rename(root, moved);
    await mkdir(root);
    await writeFile(join(root, "mine"), "keep");
  })).rejects.toThrow("SECURITY_ERROR");
  expect(await readdir(root)).toEqual(["mine"]);
  root = join(parent, "link");
  await symlink(moved, root, process.platform === "win32" ? "junction" : "dir");
  await expect(write()).rejects.toThrow(/symlink|junction/i);
});
