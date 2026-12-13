import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertTrackedSourcePath } from "@pressmake/protocol";
import { runBoundedParallel, sha256FileStreaming, sha256Hex } from "@pressmake/protocol/node";
import { assertNoSymlinkPath } from "./sandbox.js";
import { moveSlotExclusive } from "./slot-move.js";

export async function recoveryStat(file: string) {
  return lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

export async function sameRecoveryFile(a: string, b: string): Promise<boolean> {
  const left = await recoveryStat(a);
  const right = await recoveryStat(b);
  return !!left?.isFile() && !!right?.isFile() && left.dev === right.dev && left.ino === right.ino;
}

function objectId(st: { dev: bigint; ino: bigint }) {
  return `${st.dev}-${st.ino}`;
}

// Claim the alias under the existing transaction, then verify what actually
// moved. The peer's identity also locates the claim after an interruption.
async function releaseRecoveryAlias(receipt: string, peer: string): Promise<boolean> {
  const current = await recoveryStat(receipt);
  const keeper = await recoveryStat(peer);
  if (!keeper?.isFile()) return !current;
  const claimed = receipt + ".release-" + objectId(keeper);
  if (!await recoveryStat(claimed)) {
    if (!current) return true;
    if (!current.isFile() || objectId(current) !== objectId(keeper)) return false;
    moveSlotExclusive(receipt, claimed);
  }
  if (!await sameRecoveryFile(claimed, peer)) return false;
  await rm(claimed);
  return !await recoveryStat(receipt);
}

export async function releaseRecoveryReceipt(receipt: string, installed: string) {
  await releaseRecoveryAlias(receipt, installed);
}

const legacyArchiveReceipt = "archive-original.json";
const archiveName = /^mirror-conflict-[a-f0-9-]{36}$/;
const identity = /^\d+-\d+$/;
const parkedFileName = /^history-file-(\d+-\d+)-[a-f0-9-]{36}$/;

type ArchiveReceipt = { name: string; directory: string; file: string; key: string };

function archiveReceiptPath(pending: string, owner: BigIntStats) {
  // Bind the receipt to this directory even if a later transaction reuses its path.
  return path.join(pending, `archive-original-${objectId(owner)}.json`);
}

async function readArchiveReceipt(record: string, original: string, owned: boolean): Promise<ArchiveReceipt | undefined> {
  const found = await recoveryStat(record);
  if (!found) return;
  const invalid = "Invalid mirror archive receipt at " + record;
  if (!found.isFile() || found.size > 4096n) {
    if (owned) throw new Error(invalid);
    return;
  }
  await assertNoSymlinkPath(record, { leaf: "file" });
  let raw: string;
  try {
    raw = await readFile(record, "utf8");
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    // Only the body of an unbound fixed-name candidate is optional. Once a
    // receipt can be attributed, the remaining recovery operations must succeed.
    if (!owned && ["EACCES", "EPERM", "EBUSY", "EIO", "ENOENT"].includes(code ?? "")) return;
    throw Object.assign(new Error("Could not read mirror archive receipt at " + record, { cause }), { code });
  }
  let receipt: Partial<ArchiveReceipt> | null;
  try {
    receipt = JSON.parse(raw);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause;
    if (owned) throw new Error(invalid, { cause });
    return;
  }
  if (!receipt || typeof receipt.name !== "string" || !archiveName.test(receipt.name) ||
      typeof receipt.directory !== "string" || !identity.test(receipt.directory) ||
      typeof receipt.file !== "string" || !identity.test(receipt.file) ||
      typeof receipt.key !== "string" ||
      (![original, "retained-original"].includes(receipt.key) && parkedFileName.exec(receipt.key)?.[1] !== receipt.file)) {
    if (owned) throw new Error(invalid);
    return;
  }
  const { name, directory, file, key } = receipt;
  return { name, directory, file, key };
}

// A directory can stay locked after its original is evacuated. Resume the
// same handoff before replaying the mirror's publication or rollback.
export async function resumeRecoveryArchive(pending: string): Promise<string | undefined> {
  await assertNoSymlinkPath(pending, { leaf: "directory" });
  const owner = await recoveryStat(pending);
  if (!owner?.isDirectory()) throw new Error("Mirror transaction changed at " + pending);
  const record = archiveReceiptPath(pending, owner);
  const original = path.basename(pending) === "mirror-pending" ? "previous-config" : "original";
  const owned = await readArchiveReceipt(record, original, true);
  const receipt = owned ?? await readArchiveReceipt(path.join(pending, legacyArchiveReceipt), original, false);
  if (!receipt) return;
  const archive = path.join(path.dirname(pending), receipt.name);
  const bucket = await recoveryStat(archive);
  if (!bucket?.isDirectory() || objectId(bucket) !== receipt.directory) {
    // The old fixed name can belong to a user. Require the recorded archive
    // directory to corroborate those receipts before acting on them.
    if (!owned) return;
    throw new Error("Mirror archive changed at " + archive + ". Recovery transaction retained at " + pending);
  }
  const remainder = path.join(archive, "transaction");
  if (await recoveryStat(remainder)) {
    throw new Error("Mirror archive transaction already exists at " + remainder + ". Recovery transaction retained at " + pending);
  }
  const source = path.join(pending, receipt.key);
  const saved = path.join(archive, receipt.key);
  const matches = async (file: string) => {
    const st = await recoveryStat(file);
    return st?.isFile() && objectId(st) === receipt.file && st.nlink === 1n;
  };
  if (!await recoveryStat(saved) && await matches(source)) moveSlotExclusive(source, saved);
  if (!await matches(saved)) throw new Error("Mirror original could not be verified at " + source + " or " + saved);
  // Keep the old journal, intent, and unknown or newly saved files together.
  // Failure leaves the receipt and both locations available to the next open.
  moveSlotExclusive(pending, remainder);
  return archive;
}

// Both transaction roots are listed as recovery paths. They can contain
// unrelated files, even if the journal and the published document agree.
// A null manifest requests preservation of the entire transaction.
export async function retireRecoveryDirectory(
  pending: string,
  owned: { intent: string; previousJournal?: string; nextConfig?: string } | null,
) {
  const session = path.dirname(pending);
  const conflict = path.join(session, "mirror-conflict-" + randomUUID());
  const complete = path.join(session, "mirror-complete-" + randomUUID());
  if (!owned) {
    try {
      await rename(pending, conflict);
    } catch (error) {
      // A shared editor handle may allow moving its file but not its parent.
      // Record the destination before evacuating the known, detached original.
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      await assertNoSymlinkPath(pending, { leaf: "directory" });
      const leaf = path.basename(pending);
      if (leaf !== "mirror-pending" && leaf !== "mirror-separate") throw error;
      const key = leaf === "mirror-pending" ? "previous-config" : "original";
      const resumed = await resumeRecoveryArchive(pending);
      if (resumed) return resumed;
      const owner = await recoveryStat(pending);
      if (!owner?.isDirectory()) throw error;
      const record = archiveReceiptPath(pending, owner);
      const parkedFiles = (await readdir(pending)).filter(name => parkedFileName.test(name));
      for (const name of [...parkedFiles, key, "retained-original"]) {
        const src = path.join(pending, name);
        const st = await recoveryStat(src);
        if (!st?.isFile() || st.nlink !== 1n) continue;
        if (parkedFileName.test(name) && parkedFileName.exec(name)?.[1] !== objectId(st)) continue;
        await mkdir(conflict, { mode: 0o700 });
        const bucket = await recoveryStat(conflict);
        if (!bucket?.isDirectory()) throw error;
        const tmp = path.join(pending, "prepare-" + randomUUID());
        await writeFile(tmp, JSON.stringify({
          name: path.basename(conflict), key: name, directory: objectId(bucket), file: objectId(st),
        }), { flag: "wx", mode: 0o600 });
        moveSlotExclusive(tmp, record);
        const archived = await resumeRecoveryArchive(pending);
        if (!archived) throw new Error("Mirror archive receipt disappeared at " + record);
        return archived;
      }
      throw error;
    }
    return conflict;
  }
  await rename(pending, complete);
  // The decision is committed. Cleanup failures must leave a discoverable
  // directory, never undo the publication or recursively remove newcomers.
  try {
    const files = new Map([
      ["intent.json", owned.intent], ["previous-journal", owned.previousJournal], ["next-config", owned.nextConfig],
    ]);
    const entries = await readdir(complete);
    const identify = async (file: string, digest: string) => {
      const st = await recoveryStat(file);
      if (st?.isFile() && st.nlink === 1n && (await sha256FileStreaming(file)).sha256Hex === digest) {
        return [objectId(st), st.mtimeNs, st.size].join(":");
      }
    };
    const witnesses = new Map<string, string>();
    for (const name of entries) {
      const digest = files.get(name);
      const witness = digest && await identify(path.join(complete, name), digest);
      if (!witness) {
        await rename(complete, conflict);
        return conflict;
      }
      witnesses.set(name, witness);
    }
    for (const name of entries) {
      // Claim only the known file, then verify what actually moved. A save
      // to its old name during cleanup will prevent the final empty rmdir.
      const claimed = path.join(complete, "mirror-complete-" + randomUUID());
      await rename(path.join(complete, name), claimed);
      if (await identify(claimed, files.get(name)!) !== witnesses.get(name)) {
        await rename(complete, conflict);
        return conflict;
      }
      await rm(claimed);
    }
    await rmdir(complete);
  } catch {
    // Includes a private note added after enumeration and transient I/O
    // errors. The complete name itself remains listed if rename also fails.
    try { await rename(complete, conflict); return conflict; } catch { /* already discoverable */ }
  }
  return complete;
}

// Only a recovery directory can take this role. No source directory is
// relocated. Its location comes from the validated intent, never a path read
// from a handoff marker. The directory's identity is recorded by the move
// itself, so even a restart between the two renames can return it in O(1)
// history work. Only the transaction is enumerated.
async function returnHistory(transaction: string, parent: string, parked: string) {
  const st = await recoveryStat(parked);
  if (!st?.isDirectory() || !path.basename(parked).startsWith(`history-${st.dev}-${st.ino}-`)) {
    throw new Error("History directory identity changed, preserving " + parked);
  }
  // A writer may have created a new directory and saved there meanwhile.
  // Never merge trees by overwriting individual paths or recurse into them.
  if (await recoveryStat(parent)) await rename(parent, path.join(transaction, "concurrent-" + randomUUID()));
  await rename(parked, parent);
}

// Derive both locations from the same session; never take a destination
// directory from the journal. Split owners are validated by locationPath.
export async function retireConfigHistory(pending: string, saved: string): Promise<boolean> {
  const session = path.dirname(pending);
  if (path.basename(pending) !== "mirror-pending" || path.basename(session) !== "creator-session" ||
      path.dirname(saved) !== path.join(session, "previous-configs")) {
    throw new Error("Invalid config history destination");
  }
  return retireRecoveryOriginal(path.join(pending, "previous-config"), saved);
}

// If the bucket cannot move, park only the history file under the
// transaction before releasing its extra link. No public rename may replace
// an intervening save. The transaction already records the history location.
async function returnHistoryFile(parked: string, history: string, owner: string) {
  const st = await recoveryStat(parked);
  if (!st?.isFile() || !path.basename(parked).startsWith(`history-file-${st.dev}-${st.ino}-`)) {
    throw new Error("History file identity changed, preserving " + parked);
  }
  if (!await releaseRecoveryAlias(owner, parked)) return false;
  try {
    moveSlotExclusive(parked, history);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Keep the late writer discoverable without displacing the new save.
    try { moveSlotExclusive(parked, owner); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    return false;
  }
}

// A displaced editor inode is not a disposable installation receipt. Keep a
// third name until the history entry is private: an external save may replace
// the public name even after the last identity check. Caller holds the lock.
async function retireRecoveryOriginal(receipt: string, history: string): Promise<boolean> {
  const transaction = path.dirname(receipt);
  const owner = path.join(transaction, "retained-original");
  const parent = path.dirname(history);
  await assertNoSymlinkPath(transaction, { leaf: "directory" });
  await assertNoSymlinkPath(parent, { leaf: "directory", allowMissing: true });
  await assertNoSymlinkPath(owner, { leaf: "file", allowMissing: true });
  const entries = await readdir(transaction);
  async function finishDirectory(parked: string) {
    const released = await releaseRecoveryAlias(owner, path.join(parked, path.basename(history)));
    await returnHistory(transaction, parent, parked);
    return released && !(await readdir(transaction)).some(name => name.startsWith("concurrent-"));
  }
  for (const name of entries) {
    if (parkedFileName.test(name)) {
      const entry = path.join(transaction, name);
      const st = await recoveryStat(entry);
      if (st?.isFile() && name.startsWith(`history-file-${st.dev}-${st.ino}-`)) {
        return returnHistoryFile(entry, history, owner);
      }
      continue;
    }
    if (!/^history-\d+-\d+-[a-f0-9-]{36}$/.test(name)) continue;
    const parked = path.join(transaction, name);
    const st = await recoveryStat(parked);
    if (st?.isDirectory() && name.startsWith(`history-${st.dev}-${st.ino}-`)) {
      return finishDirectory(parked);
    }
  }
  if (await recoveryStat(receipt)) {
    if (!await recoveryStat(owner)) {
      if (!await sameRecoveryFile(receipt, history)) return false;
      await link(receipt, owner);
    }
  }
  if (!await releaseRecoveryAlias(receipt, owner)) return false;
  if (!await recoveryStat(owner)) return !entries.some(name => name.startsWith("concurrent-"));
  if (!await sameRecoveryFile(owner, history)) return false;
  const st = await recoveryStat(parent);
  if (!st?.isDirectory()) return false;
  const parked = path.join(transaction, `history-${st.dev}-${st.ino}-${randomUUID()}`);
  // An editor saving to the public path can no longer replace the other
  // name during unlink. No directory entries are copied or scanned.
  try {
    await rename(parent, parked);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    await assertNoSymlinkPath(history, { leaf: "file" });
    const file = await recoveryStat(owner);
    if (!file?.isFile() || !await sameRecoveryFile(owner, history)) return false;
    const entry = path.join(transaction, `history-file-${file.dev}-${file.ino}-${randomUUID()}`);
    moveSlotExclusive(history, entry);
    if (!await sameRecoveryFile(entry, owner)) {
      // A new save won before the claim. Put it back only into an empty
      // name, retaining both writers if yet another save arrived meanwhile.
      try { moveSlotExclusive(entry, history); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
      return false;
    }
    return returnHistoryFile(entry, history, owner);
  }
  const moved = await recoveryStat(parked);
  if (!moved?.isDirectory() || objectId(moved) !== objectId(st)) {
    throw new Error("History directory identity changed, preserving " + parked);
  }
  return finishDirectory(parked);
}

// The original stays named for old descriptors. Only a verified, private copy
// is linked into the empty target. Its identity is the restart receipt.
export async function installIndependentFile(source: string, target: string, transaction: string) {
  const ready = path.join(transaction, "restore-config");
  await assertNoSymlinkPath(source, { leaf: "file" });
  await assertNoSymlinkPath(ready, { leaf: "file", allowMissing: true });
  if (!await recoveryStat(ready)) {
    const tmp = path.join(transaction, "prepare-" + randomUUID());
    await copyFile(source, tmp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    if ((await sha256FileStreaming(tmp)).sha256Hex !== (await sha256FileStreaming(source)).sha256Hex) {
      throw new Error("File changed during recovery. Original retained at " + source);
    }
    await rename(tmp, ready);
  }
  await assertNoSymlinkPath(target, { leaf: "file", allowMissing: true });
  try {
    await link(ready, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return sameRecoveryFile(ready, target);
  }
}

// Strings, null, and workspace/restore without a file are the original
// mirror-separate intent format. Never accept arbitrary paths from an intent.
type Location = string | { workspace: string; file?: string } |
  { restore: string; area?: "work" | "backup"; file?: string } |
  { mirror: string; key: string; area?: "transaction" } | { live: string };
type Split = { anchor: Location | null; target: Location | null; relative?: string };
const restoreName = /^restore-[a-zA-Z0-9]{6}$/;
const mirrorName = /^mirror-(conflict|complete)-[a-f0-9-]+$/i;
const keys = ["previous-config", "displaced", "original", "next-config", "restore-config", "retained-original"];
const config = "src/config.json";

function locationPath(root: string, loc: Location) {
  const meta = path.join(root, ".pressmake");
  const session = path.join(meta, "creator-session");
  if (typeof loc === "string") {
    if (!loc || loc === "." || loc === ".." || /[\\/:\0]/.test(loc)) throw new Error("Invalid config history name");
    return path.join(session, "previous-configs", loc);
  }
  if ("live" in loc) return path.join(root, assertTrackedSourcePath(loc.live));
  if ("workspace" in loc && typeof loc.workspace === "string" && /^[\w-]+$/.test(loc.workspace)) {
    return path.join(meta, "previous-workspaces", loc.workspace, assertTrackedSourcePath(loc.file ?? config));
  }
  if ("restore" in loc && typeof loc.restore === "string" && restoreName.test(loc.restore) &&
      (loc.area === undefined || loc.area === "work" || loc.area === "backup")) {
    return path.join(meta, loc.restore, loc.area ?? "backup", assertTrackedSourcePath(loc.file ?? config));
  }
  if ("mirror" in loc && typeof loc.mirror === "string" && mirrorName.test(loc.mirror) && keys.includes(loc.key) &&
      (loc.area === undefined || loc.area === "transaction")) {
    return path.join(session, loc.mirror, loc.area ?? "", loc.key);
  }
  throw new Error("Invalid recovery location");
}

async function directories(dir: string) {
  await assertNoSymlinkPath(dir, { leaf: "directory", allowMissing: true });
  return readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
}

/** Caller holds the workspace lock. Resolve interrupted splits before checking
 * the source digest, including projects without a CreatorSession journal. */
export async function separateRecoveryLinks(root: string) {
  const meta = path.join(root, ".pressmake");
  const dir = path.join(meta, "creator-session");
  const pending = path.join(dir, "mirror-separate");
  const displaced = path.join(dir, "mirror-pending", "previous-config");
  const live = path.join(root, config);
  await assertNoSymlinkPath(dir, { leaf: "directory", allowMissing: true });

  async function finish() {
    await assertNoSymlinkPath(pending, { leaf: "directory" });
    const resumed = await resumeRecoveryArchive(pending);
    if (resumed) return path.basename(resumed);
    const record = path.join(pending, "intent.json");
    await assertNoSymlinkPath(record, { leaf: "file" });
    const raw = await readFile(record, "utf8");
    const split = JSON.parse(raw) as Split;
    const anchor = split.anchor === null ? displaced : locationPath(root, split.anchor);
    const target = split.target === null ? live : locationPath(root, split.target);
    const moved = path.join(pending, "original");
    await assertNoSymlinkPath(target, { leaf: "file", allowMissing: true });
    if (split.anchor && typeof split.anchor === "object" && "live" in split.anchor) {
      throw new Error("A live source cannot own an archived file");
    }
    if (await recoveryStat(moved)) {
      const legacyRollback = split.anchor === null && split.target === null;
      await installIndependentFile(moved, target, legacyRollback ? path.dirname(displaced) : pending);
    }
    const transferred = await retireRecoveryOriginal(moved, anchor);
    const receipt = path.join(pending, "restore-config");
    await releaseRecoveryReceipt(receipt, target);
    // A writer may have replaced the freshly installed name before cleanup.
    // Its predecessor may now only be reachable through the private receipt.
    const retained = !transferred || !!await recoveryStat(receipt);
    const archive = await retireRecoveryDirectory(pending, retained ? null : { intent: sha256Hex(raw) });
    if (!transferred) return path.basename(archive);
  }

  async function split(anchor: Location | null, target: Location, relative: string) {
    const src = locationPath(root, target);
    await assertNoSymlinkPath(src, { leaf: "file" });
    const peer = anchor === null ? displaced : locationPath(root, anchor);
    await assertNoSymlinkPath(peer, { leaf: "file" });
    if (!await sameRecoveryFile(peer, src)) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = await mkdtemp(path.join(dir, "mirror-prepare-"));
    const intent: Split = { anchor, target: src === live ? null : target, relative };
    await writeFile(path.join(tmp, "intent.json"), JSON.stringify(intent), { flag: "wx" });
    await rename(tmp, pending);
    await rename(src, path.join(pending, "original"));
    return finish();
  }

  if (await recoveryStat(pending)) await finish();
  const candidates: { loc: Location | null; relative: string }[] = [];
  await assertNoSymlinkPath(path.dirname(displaced), { leaf: "directory", allowMissing: true });
  if (await recoveryStat(displaced)) candidates.push({ loc: null, relative: config });
  for (const entry of await directories(dir)) {
    if (!entry.isDirectory() || !mirrorName.test(entry.name)) continue;
    const folder = path.join(dir, entry.name);
    await assertNoSymlinkPath(folder, { leaf: "directory" });
    // Even a completed receipt can have acquired edits or been moved by
    // another publisher. Keep an independent name instead of deleting it.
    for (const key of keys) candidates.push({ loc: { mirror: entry.name, key }, relative: config });
    const remainder = path.join(folder, "transaction");
    if ((await recoveryStat(remainder))?.isDirectory()) {
      await assertNoSymlinkPath(remainder, { leaf: "directory" });
      for (const key of keys) candidates.push({ loc: { mirror: entry.name, area: "transaction", key }, relative: config });
    }
  }
  // Old installers could leave a link for any single-file move, in either
  // direction. Only walk exceptional transactions, never ordinary workspaces.
  async function collect(restore: string, area: "work" | "backup", prefix = ""): Promise<void> {
    for (const item of await directories(path.join(meta, restore, area, prefix))) {
      const file = prefix + item.name;
      // Restore folders can also contain user notes or ignored metadata.
      // Only paths an installer could have published are migration inputs.
      try { assertTrackedSourcePath(file); }
      catch { continue; }
      if (item.isDirectory()) await collect(restore, area, file + "/");
      else if (item.isFile()) candidates.push({ loc: { restore, area, file }, relative: file });
    }
  }
  for (const entry of await directories(meta)) {
    if (!entry.isDirectory() || !restoreName.test(entry.name)) continue;
    for (const area of ["backup", "work"] as const) await collect(entry.name, area);
  }
  // A previous publisher may have moved the open editor's file into
  // restore/backup. Split its config-history alias, not the backup itself.
  for (const entry of await directories(path.join(dir, "previous-configs"))) {
    if (entry.isFile()) candidates.push({ loc: entry.name, relative: config });
  }

  // Index only still-linked files. Preserve the editor's inode under a
  // recovery name, even when the activity moved on to another version.
  const shared = await runBoundedParallel(candidates, 16, async ({ loc, relative }) => {
    const st = await recoveryStat(loc === null ? displaced : locationPath(root, loc));
    if (!st?.isFile() || st.nlink <= 1n) return null;
    if (loc && typeof loc === "object" && "mirror" in loc &&
        (loc.key === "retained-original" || loc.key === "original")) {
      // The conflict may be the last remaining peer of a non-config source
      // after interruption. Consult only a linked owner's bounded receipt.
      const folder = path.join(dir, loc.mirror);
      const top = path.join(folder, "intent.json");
      const intent = loc.area || !await recoveryStat(top) ? path.join(folder, "transaction", "intent.json") : top;
      const record = await recoveryStat(intent);
      if (record?.isFile() && record.size <= 65536n) {
        await assertNoSymlinkPath(intent, { leaf: "file" });
        const raw = await readFile(intent, "utf8");
        try {
          const split = JSON.parse(raw) as Split;
          if (split.relative) relative = assertTrackedSourcePath(split.relative);
        } catch { /* Legacy conflict receipts did not record a source path. */ }
      }
    }
    return { loc, relative, key: st.dev + ":" + st.ino };
  });
  const groups = new Map<string, { relative: string; names: (Location | null)[] }>();
  for (const item of shared) {
    if (!item) continue;
    const group = groups.get(item.key) ?? { relative: item.relative, names: [] };
    group.names.push(item.loc);
    groups.set(item.key, group);
  }
  if (!groups.size) return;
  let versions: Awaited<ReturnType<typeof directories>> | undefined;
  for (const [key, group] of groups) {
    const { names, relative: file } = group;
    async function matches(loc: Location) {
      const p = locationPath(root, loc);
      // A different revision may have a regular file in place of a directory.
      const parent = await recoveryStat(path.dirname(p)).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOTDIR") return null;
        throw err;
      });
      if (!parent?.isDirectory()) return false;
      await assertNoSymlinkPath(path.dirname(p), { leaf: "directory" });
      const st = await recoveryStat(p);
      return st?.isFile() && st.dev + ":" + st.ino === key;
    }
    const current = { live: file };
    if (await matches(current)) names.push(current);
    const first = names[0]!;
    const count = (await recoveryStat(first === null ? displaced : locationPath(root, first)))?.nlink;
    // Look up corresponding paths only when the link count implies an
    // additional name. Prefer keeping the original under a workspace backup.
    if (count && count > BigInt(names.length)) {
      versions ??= await directories(path.join(meta, "previous-workspaces"));
      for (const entry of versions) {
        if (!entry.isDirectory() || !/^[\w-]+$/.test(entry.name)) continue;
        const peer = { workspace: entry.name, file };
        if (await matches(peer)) names.splice(first === null ? 1 : 0, 0, peer);
        if (BigInt(names.length) >= count) break;
      }
    }
    let anchor = names[0]!;
    for (const target of names.slice(1)) {
      if (target === null) continue;
      const mirror = await split(anchor, target, file);
      if (!mirror) continue;
      // A replacement of the original history path cannot stand in for
      // the editor's inode when detaching the rest of a many-name group.
      for (const candidate of ["retained-original", "original"]) {
        const owner = { mirror, key: candidate };
        if (await matches(owner)) { anchor = owner; break; }
      }
    }
  }
}
