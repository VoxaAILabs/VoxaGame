import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isGeneratedSlotVersion, type SlotVersion } from "../asset-slot-versions.js";

export const SLOT_CUSTODY_FILE = "slot-texture-custody-v2.json";
export type SlotFileWitness = SlotVersion & { identity: string };
const localSchema = z.array(z.object({ slotId: z.string(), path: z.string(), hash: z.string(), identity: z.string() }).strict());
export function slotFileIdentity(st: BigIntStats): string | undefined {
  return st.isFile() && st.ino !== 0n && st.birthtimeNs > 0n ? `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.mtimeNs}` : undefined;
}

export async function observeSlotFile(root: string, record: SlotVersion): Promise<SlotFileWitness | undefined> {
  if (!isGeneratedSlotVersion(record)) return;
  const file = path.join(root, record.path);
  try {
    if (await realpath(file) !== file) return;
    const identity = slotFileIdentity(await lstat(file, { bigint: true }));
    if (identity) return { ...record, identity };
  } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

/** The mutable checkout must still contain the exact file created or materialized by the host. */
export async function readOwnedSlotFiles(workspace: string): Promise<SlotFileWitness[]> {
  const root = await realpath(workspace);
  const file = path.join(root, ".pressmake", SLOT_CUSTODY_FILE);
  try {
    if (await realpath(file) !== file) return [];
    const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let records;
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.size > 2 * 1024 * 1024) return [];
      records = localSchema.safeParse(JSON.parse(await fd.readFile("utf8")));
      const live = await lstat(file);
      if (await realpath(file) !== file || st.ino !== live.ino || st.dev !== live.dev || st.ctimeMs !== live.ctimeMs) return [];
    } finally { await fd.close(); }
    if (!records.success || new Set(records.data.map(r => r.path)).size !== records.data.length) return [];
    const owned: SlotFileWitness[] = [];
    for (const r of records.data) if ((await observeSlotFile(root, r))?.identity === r.identity) owned.push(r);
    return owned;
  } catch (err) {
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** Only portable positive proofs enter the source digest. V1 workspaces keep their original hash. */
export function slotOwnershipFields(records: readonly SlotFileWitness[], files: readonly { path: string; sha256Hex: string }[]) {
  if (!records.length) return {};
  const byPath = new Map(files.map(file => [file.path, file.sha256Hex]));
  const ownedSlotVersions = records.filter(r => byPath.get(r.path) === r.hash).map(({ slotId, path, hash }) => ({ slotId, path, hash }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return ownedSlotVersions.length ? { ownedSlotVersions } : {};
}
