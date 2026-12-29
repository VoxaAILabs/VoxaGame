import { MAX_DRACO_TRIANGLES, MAX_DRACO_VERTICES } from "@pressmake/protocol/draco";
import type { GlbBounds } from "./glb.js";

// Keep the inspector's four-decimal public representation, but do not use
// rounded display coordinates to scale small assets or decode Draco twice.
const exactBounds = new WeakMap<GlbBounds, Pick<GlbBounds, "min" | "max">>();

export function reportBounds(min: GlbBounds["min"], max: GlbBounds["max"]): GlbBounds {
  const round = (n: number) => Number(n.toFixed(4));
  const bounds: GlbBounds = {
    min: [round(min[0]), round(min[1]), round(min[2])],
    max: [round(max[0]), round(max[1]), round(max[2])],
    size: [round(max[0] - min[0]), round(max[1] - min[1]), round(max[2] - min[2])],
  };
  exactBounds.set(bounds, { min, max });
  return bounds;
}

export function normalizationBounds(bounds: GlbBounds) {
  return exactBounds.get(bounds);
}

/** Validate the declaration before either reader can coerce invalid values. */
export function isIndexAccessor(accessor: {
  type?: unknown; componentType?: unknown; normalized?: unknown; count?: unknown;
}): boolean {
  return accessor.type === "SCALAR" && (accessor.normalized === undefined || accessor.normalized === false) &&
    (accessor.componentType === 5121 || accessor.componentType === 5123 || accessor.componentType === 5125) &&
    typeof accessor.count === "number" && Number.isSafeInteger(accessor.count) && accessor.count > 0;
}

/** One byte per stored vertex. An absent index stream draws the entire accessor.
 * Callers must distinguish an unreadable stream from an absent one. */
export function referencedVertexMask(
  vertexCount: number,
  indices: { count: number; read(index: number, component: number): number } | undefined,
  signal?: AbortSignal,
): Uint8Array | undefined {
  if (!indices) return undefined;
  if (!Number.isSafeInteger(vertexCount) || vertexCount < 1 || vertexCount > MAX_DRACO_VERTICES ||
      !Number.isSafeInteger(indices.count) || indices.count < 1 || indices.count > MAX_DRACO_TRIANGLES * 3) {
    throw new Error("Invalid or oversized glTF indexed geometry");
  }
  signal?.throwIfAborted();
  const mask = new Uint8Array(vertexCount);
  for (let i = 0; i < indices.count; i++) {
    if (i > 0 && i % 4096 === 0) signal?.throwIfAborted();
    const index = indices.read(i, 0);
    if (!Number.isSafeInteger(index) || index < 0 || index >= vertexCount) {
      throw new Error("glTF mesh index references a missing vertex");
    }
    mask[index] = 1;
  }
  return mask;
}
