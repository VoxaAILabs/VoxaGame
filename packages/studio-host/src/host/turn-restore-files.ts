import { createRestrictedWorkspaceOps, listChangedSourceEntries, type VerifiedSourceSnapshot } from "@pressmake/core";
import { AssetsManifestSchema, GameConfigSchema, canonicalJson } from "@pressmake/protocol";
import { assertNoPortablePathCollisions } from "@pressmake/protocol/node";
import type { TurnRestoreConflict } from "../rpc.js";

type Source = VerifiedSourceSnapshot;
type Entry = Source["files"][number];
const CONFIG = "src/config.json";
const ASSETS = "src/assets.manifest.json";
const MAX_TEXT = 4 * 1024 * 1024;
const MAX_RESTORE_BYTES = 128 * 1024 * 1024;
const textFile = /\.(?:[cm]?[jt]sx?|json|html?|css|svg|gd|tscn|tres|glsl|wgsl|txt|md)$/i;
const binaryFile = /\.(?:png|jpe?g|webp|gif|wav|mp3|ogg|m4a|flac|glb)$/i;

export function blocked(reason: TurnRestoreConflict["reason"], paths: string[] = []): TurnRestoreConflict {
  return { status: "blocked", reason, paths: [...new Set(paths)].sort() };
}

function index(source: Source) {
  return new Map(source.files.map(file => [file.path, file]));
}

async function metadata(source: Source) {
  const read = async (path: string) => {
    const bytes = await source.readFile(path, MAX_TEXT);
    if (!bytes) throw new Error("Missing sealed metadata");
    return JSON.parse(bytes.toString("utf8"));
  };
  const config = GameConfigSchema.parse(await read(CONFIG));
  const { slots } = AssetsManifestSchema.parse(await read(ASSETS));
  return { config, slots: new Map(slots.map(slot => [slot.slotId, slot])) };
}

// Refuse an inverse if a later consumer names a changed input, or a file
// being restored names a later dependency. Also guard extensionless imports.
async function consumers(source: Source, paths: readonly string[], names: Set<string>) {
  const matches: string[] = [];
  for (const path of paths) {
    if (!textFile.test(path)) continue;
    const bytes = await source.readFile(path, MAX_TEXT);
    if (!bytes) continue;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if ([...names].some(name => text.includes(name)) ||
        /\b(?:import|require)\s*\((?!\s*(?:"[^"\n]*"|'[^'\n]*')\s*\))/.test(text)) matches.push(path);
  }
  return matches;
}

function dependencyNames(paths: readonly string[]) {
  const names = new Set<string>();
  for (const file of paths) {
    const name = file.split("/").at(-1)!;
    names.add(name);
    if (/\.[cm]?[jt]sx?$/.test(name)) {
      const stem = name.slice(0, name.lastIndexOf("."));
      names.add("/" + stem);
      names.add('"' + stem + '"');
      names.add("'" + stem + "'");
    }
  }
  return names;
}

export interface InverseFiles {
  status: "ready";
  paths: string[];
  candidate: Entry[];
}

// base → tip is the whole adopted turn. "later" includes every direct edge
// on the current branch, so a later rewrite followed by a revert still conflicts.
export async function planInverseFiles(
  base: Source, tip: Source, head: Source, later: Set<string>,
): Promise<InverseFiles | TurnRestoreConflict> {
  const paths = listChangedSourceEntries(base.files, tip.files);
  if (!paths.length) return blocked("unchanged");
  const before = index(base);
  const adopted = index(tip);
  const live = index(head);
  const overlap = paths.filter(path => later.has(path) ||
    adopted.get(path)?.sha256Hex !== live.get(path)?.sha256Hex ||
    adopted.get(path)?.ownedBySlot !== live.get(path)?.ownedBySlot);
  if (overlap.length) return blocked("overlap", overlap);

  const conflicts = new Set<string>();
  const candidate = new Map(live);
  for (const path of paths) {
    const original = before.get(path);
    // Slot custody, executable dependencies and creator policies have their
    // own authorization and ownership transitions, outside a file inverse.
    if (original?.ownedBySlot || adopted.get(path)?.ownedBySlot ||
        (!textFile.test(path) && !binaryFile.test(path)) ||
        /(?:^|\/)(?:asset-slot-versions|design-constraints|package(?:-lock)?|tsconfig|project)\.json$/i.test(path) ||
        Math.max(original?.bytes ?? 0, adopted.get(path)?.bytes ?? 0) > MAX_RESTORE_BYTES) conflicts.add(path);
    if (original) candidate.set(path, original);
    else candidate.delete(path);
  }
  try { assertNoPortablePathCollisions([...candidate.keys()]); }
  catch { return blocked("dependency", paths); }

  const [a, b, c] = await Promise.all([metadata(base), metadata(tip), metadata(head)]);
  const affected = dependencyNames(paths);
  const compare = (x: unknown, y: unknown) => canonicalJson(x ?? null) === canonicalJson(y ?? null);
  for (const key of new Set([...Object.keys(a.config.values), ...Object.keys(b.config.values)])) {
    if (a.config.values[key] === b.config.values[key]) continue;
    affected.add(key);
    if (b.config.values[key] !== c.config.values[key]) conflicts.add(CONFIG);
  }
  for (const id of new Set([...a.slots.keys(), ...b.slots.keys(), ...c.slots.keys()])) {
    const previous = a.slots.get(id);
    const saved = b.slots.get(id);
    const current = c.slots.get(id);
    const versions = [previous, saved, current];
    const changed = !compare(previous, saved);
    if (!changed && !versions.some(slot => slot && paths.includes(slot.adoptedPath))) continue;
    affected.add(id);
    if (!compare(saved, current)) conflicts.add(ASSETS);
    for (const slot of versions) {
      if (!slot) continue;
      affected.add(slot.adoptedPath.split("/").at(-1)!);
      if (later.has(slot.adoptedPath)) conflicts.add(slot.adoptedPath);
    }
    const restored = paths.includes(ASSETS) ? previous : current;
    for (const [slot, files] of [[previous, before], [saved, adopted], [current, live], [restored, candidate]] as const) {
      if (slot && slot.adoptedHash !== files.get(slot.adoptedPath)?.sha256Hex) conflicts.add(slot.adoptedPath);
    }
  }

  const independent = listChangedSourceEntries(tip.files, head.files);
  const sensitive = (file: string) => binaryFile.test(file) || [CONFIG, ASSETS, "src/editable-document.json"].includes(file);
  // Dynamic consumers cannot generally be reconstructed from a snapshot.
  // For asset and parameter changes only allow independent, inspectable data.
  const executable = (file: string) => !/\.(?:txt|md|css)$/i.test(file) && !binaryFile.test(file);
  if (paths.some(sensitive)) {
    for (const path of independent) if (executable(path)) conflicts.add(path);
  }
  if (paths.some(executable)) {
    for (const path of independent) if (sensitive(path)) conflicts.add(path);
  }
  // A GLB can reference an external texture. Without a verified consumer
  // graph, the binary alone cannot prove these two changes independent.
  if (paths.some(p => /\.glb$/i.test(p)) && independent.some(p => binaryFile.test(p)) ||
      paths.some(p => binaryFile.test(p)) && independent.some(p => /\.glb$/i.test(p))) {
    for (const path of independent) if (binaryFile.test(path)) conflicts.add(path);
  }
  for (const file of await consumers(head, independent, affected)) conflicts.add(file);
  for (const file of await consumers(base, paths, dependencyNames(independent))) conflicts.add(file);
  if (conflicts.size) return blocked("dependency", [...conflicts]);
  return { status: "ready", paths, candidate: [...candidate.values()] };
}

export async function applyInverseFiles(
  workspace: string, paths: string[], head: Source, desired: Source, signal: AbortSignal,
) {
  const ops = createRestrictedWorkspaceOps(workspace, { maxFileBytes: MAX_RESTORE_BYTES });
  const active = index(head);
  const target = index(desired);
  for (const path of paths) {
    signal.throwIfAborted();
    const expectedBaseHash = active.get(path)?.sha256Hex;
    if (!target.has(path)) {
      if (!expectedBaseHash) throw new Error("Missing inverse input");
      await ops.deleteFile(path, expectedBaseHash);
    } else {
      const bytes = await desired.readFile(path, MAX_RESTORE_BYTES);
      if (!bytes) throw new Error("Missing sealed inverse file");
      await ops.writeBytes(path, bytes, { maxFileBytes: MAX_RESTORE_BYTES, expectedBaseHash: expectedBaseHash ?? null, signal });
    }
  }
}
