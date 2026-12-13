import { link, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import type { AssetSlotEntry } from "@pressmake/protocol";
import {
  SLOT_CUSTODY_FILE, isGeneratedSlotVersion, observeSlotFile, readOwnedSlotFiles, slotFileIdentity,
  type SlotFileWitness, type SlotVersion,
} from "@pressmake/protocol/node";
import { assertNoSymlinkPath, createRestrictedWorkspaceOps, openVerifiedRegularFile } from "./sandbox.js";

/** Private local custody is deliberately excluded from user source and engine output. */
export async function bindSlotWitnesses(workspace: string, additions: readonly SlotFileWitness[]) {
  if (!additions.length) return;
  const root = await realpath(workspace);
  const metadata = path.join(root, ".pressmake");
  await assertNoSymlinkPath(metadata, { leaf: "directory", allowMissing: true });
  await mkdir(metadata, { recursive: true });
  const ops = createRestrictedWorkspaceOps(metadata);
  await ops.withWriteLocks!([SLOT_CUSTODY_FILE], async files => {
    const known = new Map((await readOwnedSlotFiles(root)).map(record => [record.path, record]));
    for (const record of additions) {
      if ((await observeSlotFile(root, record))?.identity === record.identity) known.set(record.path, record);
    }
    const bytes = Buffer.from(JSON.stringify([...known.values()]));
    if (bytes.length <= 2 * 1024 * 1024) await files.writeBytes(SLOT_CUSTODY_FILE, bytes, { maxFileBytes: 2 * 1024 * 1024 });
  });
}

/** Attest the private copy's inode, then publish it without replacing any concurrent author file. */
export async function copyOwnedSlotFile<T>(dest: string, record: SlotVersion, copy: (file: string) => Promise<T>, witnesses: SlotFileWitness[]) {
  const parent = path.dirname(dest);
  const scratch = await mkdtemp(path.join(parent, ".pm-slot-"));
  const temp = path.join(scratch, "file");
  try {
    const result = await copy(temp);
    const fd = await openVerifiedRegularFile(temp);
    try {
      const identity = slotFileIdentity(await fd.stat({ bigint: true }));
      await assertNoSymlinkPath(parent, { leaf: "directory" });
      await link(temp, dest);
      if (identity) witnesses.push({ ...record, identity });
    } finally { await fd.close(); }
    return result;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function recordSlotVersions(workspace: string, slots: readonly AssetSlotEntry[], created: ReadonlyMap<string, string>) {
  if (!created.size) return;
  const witnesses: SlotFileWitness[] = [];
  for (const slot of slots) {
    const identity = created.get(slot.adoptedPath);
    const record = { slotId: slot.slotId, path: slot.adoptedPath, hash: slot.adoptedHash };
    if (identity && slot.runtimeUsage === "manifest-texture" && isGeneratedSlotVersion(record)) witnesses.push({ ...record, identity });
  }
  if (!witnesses.length) return;
  let engineId: string;
  try {
    ({ engineId } = JSON.parse(await createRestrictedWorkspaceOps(workspace).readText("design-constraints.json")));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (engineId === "phaser-2d" || engineId === "three-3d") await bindSlotWitnesses(workspace, witnesses);
}
