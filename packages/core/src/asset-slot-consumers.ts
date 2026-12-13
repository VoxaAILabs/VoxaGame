import type { AssetSlotEntry } from "@pressmake/protocol";
import type { RestrictedWorkspaceOps } from "./sandbox.js";

export class AssetAdoptionError extends Error {
  readonly code = "ASSET_ADOPTION_REJECTED" as const;
  constructor(message: string) {
    super(message);
    this.name = "AssetAdoptionError";
  }
}

export function assertRasterSlotEncoding(slot: { slotId: string; adoptedPath?: string; runtimeUsage?: AssetSlotEntry["runtimeUsage"] }) {
  // Older manifests only record the RGBE loader's adopted HDR file.
  if (slot.runtimeUsage === "radiance-environment" || /\.hdr$/i.test(slot.adoptedPath ?? "")) {
    throw new AssetAdoptionError(`Slot "${slot.slotId}" requires a Radiance HDR environment map; a PNG, WebP or JPEG cannot be adopted here`);
  }
}

export function usesLegacyAssetPath(slot: AssetSlotEntry, slots: readonly AssetSlotEntry[]): boolean {
  return !slot.audioEvent && slot.runtimeUsage !== "manifest-texture" &&
    !slots.some(other => other.slotId !== slot.slotId && other.adoptedPath === slot.adoptedPath);
}

/** Legacy consumers store complete URL literals. A path prefix in a different URL is not a binding. */
export async function rewriteLegacyAssetReferences(
  ops: RestrictedWorkspaceOps, manifest: string, replacements: ReadonlyMap<string, string>,
) {
  if (!replacements.size) return;
  for (const file of await ops.listFiles()) {
    if (file === manifest || file === "src/editable-document.json") continue;
    if (file !== "index.html" && !file.startsWith("src/")) continue;
    if (!/\.(?:html|css|[cm]?js|tsx?|jsx|json)$/i.test(file)) continue;
    const stat = await ops.statFile(file);
    if (stat.bytes > 2 * 1024 * 1024) continue;
    const source = await ops.readText(file);
    let next = source.replace(/(["'`(])(\.\/)?(assets\/[\w.\/-]+)([?#][^"'\s()`<>]*)?(["'`)])/g,
      (match, open: string, prefix: string | undefined, url: string, suffix: string | undefined, close: string) => {
        const replacement = replacements.get(url);
        return replacement && (open === close || (open === "(" && close === ")"))
          ? open + (prefix ?? "") + replacement + (suffix ?? "") + close : match;
      });
    if (file.endsWith(".html")) next = next.replace(/(\b(?:src|href|poster)\s*=\s*)(\.\/)?(assets\/[\w.\/-]+)(?=[\s>?#])/gi,
      (match, attr: string, prefix: string | undefined, url: string) =>
        replacements.has(url) ? attr + (prefix ?? "") + replacements.get(url) : match);
    if (next !== source) await ops.writeText(file, next);
  }
}
