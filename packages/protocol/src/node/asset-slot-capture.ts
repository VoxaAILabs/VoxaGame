import { readTemplateAssetConsumers } from "./template-asset-consumer.js";
import path from "node:path";
import { AssetsManifestSchema } from "../creative.js";
import { isPcm16EventWav } from "../audio-layout.js";
import { SLOT_VERSIONS_FILE, type SlotVersion } from "../asset-slot-versions.js";
import { canonicalJson } from "../codec.js";
import { readVerifiedBuildSource, sha256Hex, type BuildSourceEntry } from "../node-hash.js";

const MANIFEST = "src/assets.manifest.json";
const EDITABLE = "src/editable-document.json";
const CONFIG = "src/config.json";
const DESIGN = "design-constraints.json";
type Entries = ReadonlyMap<string, BuildSourceEntry>;

// Raster files cannot name another texture. Preserve all license files as static outputs.
function mayDeclareConsumers(file: string): boolean {
  return ![MANIFEST, EDITABLE, SLOT_VERSIONS_FILE].includes(file) &&
    !/\.(?:png|jpe?g|webp)$/i.test(file) &&
    !/(?:^|\/)(?:license|licence|credits|third_party_notices)(?:[._-][^/]*)?\.(?:md|txt)$/i.test(file);
}

export async function runtimeConsumerGraphHash(entries: Entries): Promise<string> {
  const graph = [];
  // Use the hashes already verified during build capture, including static ES modules and model data.
  for (const file of [...entries.keys()].filter(mayDeclareConsumers).sort()) {
    const entry = entries.get(file)!;
    // PCM samples, including earlier takes kept for undo, have no texture edges.
    // Keep every sample in the build and source hash, and fail closed on unknown data.
    if (/^assets\/.*\.wav$/i.test(file) && entry.bytes <= 16 * 1024 * 1024 &&
      isPcm16EventWav(await readVerifiedBuildSource(entry))) continue;
    let hash = entry.sha256Hex;
    if ((file === CONFIG || file === DESIGN) && entry.bytes <= 2 * 1024 * 1024) {
      const data = JSON.parse((await readVerifiedBuildSource(entry)).toString("utf8"));
      if (!data || typeof data !== "object") {
        graph.push([file, hash]);
        continue;
      }
      if (file === DESIGN && typeof data.gameTitle === "string") delete data.gameTitle;
      if (file === CONFIG && data.values) {
        for (const [key, value] of Object.entries(data.values)) {
          if (typeof value === "number" || typeof value === "boolean") data.values[key] = { type: typeof value };
        }
      }
      hash = sha256Hex(canonicalJson(data));
    }
    graph.push([file, hash]);
  }
  return sha256Hex(canonicalJson(graph));
}

async function jsonText(entries: Entries, name: string): Promise<string | undefined> {
  const entry = entries.get(name);
  if (!entry || entry.bytes > 2 * 1024 * 1024) return undefined;
  return (await readVerifiedBuildSource(entry)).toString("utf8");
}

/** The build receipt must change if the installed engine's approved consumers change. */
export async function installedSlotConsumerContracts(templates: string) {
  return (await readTemplateAssetConsumers(templates))
    .filter(rule => rule.distribution || rule.verifiedJsConsumer)
    .map(({ slotId, distribution, ...contract }) => ({
      slotId, ...distribution, ...(contract.verifiedJsConsumer && contract),
    }));
}

/** Only exclude a verified platform version when the installed template still owns its consumer graph. */
export async function retiredSlotVersionPaths(templates: string, entries: Entries, owned: readonly SlotVersion[], signal?: AbortSignal) {
  const retired = new Map<string, string>();
  const manifest = await jsonText(entries, MANIFEST);
  const editable = await jsonText(entries, EDITABLE);
  if (!owned.length || !manifest || (entries.has(EDITABLE) && !editable)) return retired;
  try {
    const manifestData = JSON.parse(manifest);
    const slots = AssetsManifestSchema.parse(manifestData).slots;
    const liveBindings = new Set(slots.map(slot => slot.adoptedPath));
    const manifestTextures = new Set(slots.filter(slot => slot.runtimeUsage === "manifest-texture").map(slot => slot.slotId));
    const metadata = JSON.stringify([manifestData, editable ? JSON.parse(editable) : null]);
    const referencedHashes = new Set([...metadata.matchAll(/\b(?:[0-9a-f]{64}|[0-9a-f]{10})\b/gi)]
      .map(match => match[0].slice(0, 10).toLowerCase()));
    const candidates = owned.filter(record =>
      manifestTextures.has(record.slotId) && !liveBindings.has(record.path) && !referencedHashes.has(record.hash.slice(0, 10)));
    if (!candidates.length) return retired;
    const graphHash = await runtimeConsumerGraphHash(entries);
    const trusted = (await installedSlotConsumerContracts(templates)).filter(contract =>
      contract.graph === graphHash || contract.previousGraphs?.includes(graphHash));
    for (const record of candidates) {
      if (trusted.some(contract => contract.slotId === record.slotId && contract.directory === path.posix.dirname(record.path))) {
        retired.set(record.path, record.hash);
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    // Malformed or missing optional evidence (including a custom template install) authorizes no exclusion.
    if (!(error instanceof SyntaxError) && !(error instanceof Error && error.name === "ZodError") &&
      (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return retired;
}
