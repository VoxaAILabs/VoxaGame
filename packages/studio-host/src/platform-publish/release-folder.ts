import { randomUUID } from "node:crypto";
import {
  lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats,
} from "node:fs";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { assertLocalNonNetworkRootAsync, assertNoSymlinkPathSync } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
// Same native no-replace helper bundled with the worker for core CAS transactions.
// A check followed by ordinary rename could replace a racing empty directory.
import { moveSlotExclusive } from "../../../core/dist/slot-move.js";
import { writeAtomicExportFile } from "../export-destination.js";
import type { PlatformFiles } from "./adapter.js";
import { checkedPaths, PlatformError, platformFileHashes } from "./verified-entries.js";

interface ReleaseOptions {
  authorizedRoot: string;
  driveHelperPath?: string;
  signal: AbortSignal;
  beforeCommit: () => Promise<void>;
  assertCurrent?: () => void;
}

const stat = (file: string) => lstatSync(file, { bigint: true });
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;

export async function writeReleaseFolder(folderName: string, files: PlatformFiles, opts: ReleaseOptions) {
  const { signal } = opts;
  signal.throwIfAborted();
  checkedPaths([folderName]);
  if (folderName.includes("/") || !files.size || !path.isAbsolute(opts.authorizedRoot)) throw new PlatformError("SECURITY_ERROR");
  const manifest = platformFileHashes(files);
  const root = await assertLocalNonNetworkRootAsync(opts.authorizedRoot, opts);
  assertNoSymlinkPathSync(root, { leaf: "directory" });
  const parent = realpathSync(root);
  const parentStat = stat(parent);
  const dest = path.join(parent, folderName);
  const temp = path.join(parent, ".platform-" + randomUUID());
  const owned = new Map<string, BigIntStats>();

  function checkRoot() {
    assertNoSymlinkPathSync(root, { leaf: "directory" });
    if (realpathSync(root) !== parent || !same(parentStat, stat(parent))) throw new PlatformError("SECURITY_ERROR");
  }
  function checkOwned(file: string) {
    const expected = owned.get(file);
    if (!expected) throw new PlatformError("SECURITY_ERROR");
    assertNoSymlinkPathSync(file, { leaf: expected.isDirectory() ? "directory" : "file" });
    const now = stat(file);
    if (!same(now, expected) || (now.isFile() && now.nlink !== 1n)) throw new PlatformError("SECURITY_ERROR");
    return now;
  }
  function assertFresh() {
    if (lstatSync(dest, { throwIfNoEntry: false })) throw new PlatformError("DESTINATION_EXISTS");
  }
  function createDirectory(dir: string) {
    mkdirSync(dir, { mode: 0o700 });
    owned.set(dir, stat(dir));
  }
  assertFresh();
  try {
    checkRoot();
    createDirectory(temp);
    for (const { path: name } of manifest) {
      signal.throwIfAborted();
      checkRoot();
      checkOwned(temp);
      let dir = temp;
      for (const part of name.split("/").slice(0, -1)) {
        dir = path.join(dir, part);
        if (!owned.has(dir)) createDirectory(dir);
        checkOwned(dir);
      }
      const file = path.join(temp, name);
      const bytes = files.get(name)!;
      if (name.endsWith(".zip")) {
        const sibling = path.join(dir, ".zip-" + randomUUID());
        await writeAtomicExportFile(sibling, bytes, { ...opts, authorizedRoot: temp });
        checkRoot();
        checkOwned(dir);
        owned.set(sibling, stat(sibling));
        checkOwned(sibling);
        moveSlotExclusive(sibling, file);
        owned.set(file, owned.get(sibling)!);
        owned.delete(sibling);
      } else {
        const handle = await open(file, "wx", 0o600);
        try {
          owned.set(file, await handle.stat({ bigint: true }));
          checkRoot();
          checkOwned(dir);
          checkOwned(file);
          await handle.writeFile(bytes, { signal });
          await handle.sync();
        } finally { await handle.close(); }
      }
    }
    await opts.beforeCommit();
    const readBack = new Map<string, BigIntStats>();
    for (const item of manifest) {
      signal.throwIfAborted();
      checkRoot();
      const file = path.join(temp, item.path);
      const before = checkOwned(file);
      if (before.size !== BigInt(item.bytes) || sha256Hex(await readFile(file, { signal })) !== item.sha256) {
        throw new PlatformError("VERIFICATION_FAILED");
      }
      readBack.set(file, before);
    }
    signal.throwIfAborted();
    checkRoot();
    for (const [file, expected] of owned) {
      const current = checkOwned(file);
      if (expected.isDirectory()) {
        if (readdirSync(file).some(child => !owned.has(path.join(file, child)))) throw new PlatformError("SECURITY_ERROR");
      } else if (current.ctimeNs !== readBack.get(file)?.ctimeNs) throw new PlatformError("VERIFICATION_FAILED");
    }
    opts.assertCurrent?.();
    assertFresh();
    moveSlotExclusive(temp, dest);
  } catch (error) {
    // Never recursively delete a tree that could have gained foreign children.
    for (const [file, identity] of [...owned].reverse()) {
      try {
        checkRoot();
        checkOwned(temp);
        checkOwned(file);
        if (identity.isDirectory()) rmdirSync(file);
        else unlinkSync(file);
      } catch { /* Preserve changed paths and non-empty directories. */ }
    }
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") throw new PlatformError("DESTINATION_EXISTS");
    throw error;
  }
}
