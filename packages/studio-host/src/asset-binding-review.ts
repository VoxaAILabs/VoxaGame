import { sanitizeLocalPathsForStorage, type LocalCasStore } from "@pressmake/core";
import { AssetsManifestSchema, MAX_MODEL3D_FILE_BYTES } from "@pressmake/protocol";
import { BINDINGS_PATH, diffSlotBindings, type BindingDiff } from "./active-asset-bindings.js";

const manifestPath = "src/assets.manifest.json";

// Promotion runs before the orchestrator seals the source. Retain only the
// baseline link, never observations or asset bytes. A review must resolve the
// matching manifest and files from the actual sealed revision. The evidence
// directory is the project identity available to the author-only handoff.
interface Replacement {
  store: WeakRef<LocalCasStore>;
  baseline: string;
  manifestHash: string;
  slots: string[];
}
const replacements = new Map<string, Replacement>();

export function recordBindingReplacement(store: LocalCasStore, baseline: string, manifestHash: string, diffs: BindingDiff[]) {
  if (!diffs.length) return;
  replacements.delete(store.evidenceDir);
  if (replacements.size >= 32) replacements.delete(replacements.keys().next().value!);
  replacements.set(store.evidenceDir, {
    store: new WeakRef(store), baseline, manifestHash, slots: [...new Set(diffs.map(d => d.slot))],
  });
}

export async function reviewBindingReplacement(evidenceDir: string, sourceRev: string) {
  const link = replacements.get(evidenceDir);
  const store = link?.store.deref();
  if (!link || !store || sourceRev === link.baseline) return [];
  const candidate = await store.openSourceSnapshot(sourceRev);
  const files = new Map(candidate.files.map(f => [f.path, f.sha256Hex]));
  if (files.get(manifestPath) !== link.manifestHash) return [];
  const previous = await store.openSourceSnapshot(link.baseline);
  if (files.get(BINDINGS_PATH) !== previous.files.find(f => f.path === BINDINGS_PATH)?.sha256Hex) return [];
  const readSlots = async (source: typeof previous) => {
    const bytes = await source.readFile(manifestPath, 4 * 1024 * 1024);
    return AssetsManifestSchema.parse(JSON.parse(bytes!.toString("utf8"))).slots;
  };
  const before = await readSlots(previous), after = await readSlots(candidate);
  const diffs: BindingDiff[] = [];
  for (const id of link.slots) {
    const slot = before.find(s => s.slotId === id), next = after.find(s => s.slotId === id);
    if (!slot || !next || slot.kind !== next.kind || files.get(next.adoptedPath) !== next.adoptedHash.toLowerCase()) continue;
    const bytes = await candidate.readFile(next.adoptedPath, MAX_MODEL3D_FILE_BYTES);
    if (bytes) diffs.push(...await diffSlotBindings(previous, slot, {
      path: next.adoptedPath, bytes, digest: next.adoptedHash, readFile: candidate.readFile,
    }));
  }
  return diffs;
}

export function bindingReviewLine(diff: BindingDiff) {
  const vector = (values: number[]) => "[" + values.map(n => Number(n.toFixed(4))).join(",") + "]";
  const { previousValue: before, candidateValue: after } = diff;
  const showOrientation = vector(before?.orientation ?? []) !== vector(after?.orientation ?? []);
  const showScale = vector(before?.scale ?? []) !== vector(after?.scale ?? []);
  const describe = (value: BindingDiff["previousValue"]) => {
    if (!value) return "unknown";
    const node = value.orientation ? [value.parent, value.node].filter(Boolean).join("/") : value.node;
    const location = value.source + (node ? " " + node.slice(0, 80) : "");
    const position = vector(value.position) + (value.orientation ? "" : "px");
    const orientation = showOrientation && value.orientation ? " q" + vector(value.orientation) : "";
    return location + " " + position + orientation + (showScale ? " s" + vector(value.scale) : "");
  };
  return sanitizeLocalPathsForStorage(
    diff.status + " " + diff.slot + "." + diff.bindingName + " at " + diff.consumer + " " +
    describe(before) + " -> " + describe(after) + ". Retest " + diff.actionOrPose + ".",
  ).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ");
}
