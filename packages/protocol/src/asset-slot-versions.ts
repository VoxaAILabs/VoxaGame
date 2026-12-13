import { z } from "zod";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";

/** Source-only ownership receipts. They travel with a rollback, outside the static assets directory. */
export const SLOT_VERSIONS_FILE = "asset-slot-versions.json";
export const SlotVersionsSchema = z.object({
  schemaVersion: z.literal(1),
  versions: z.array(z.object({ slotId: z.string(), path: z.string(), hash: z.string() }).strict()),
}).strict();
export type SlotVersion = z.infer<typeof SlotVersionsSchema>["versions"][number];

export function isGeneratedSlotVersion({ slotId, path, hash }: SlotVersion): boolean {
  if (!isValidSha256Hex(hash) || !path.startsWith("assets/")) return false;
  try { assertSafeRelativePosixPath(path); } catch { return false; }
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  const dot = leaf.lastIndexOf(".");
  const stem = leaf.slice(0, dot);
  const extension = leaf.slice(dot + 1);
  return stem === slotId + "-" + hash.slice(0, 10) && ["png", "jpg", "jpeg", "webp"].includes(extension);
}
