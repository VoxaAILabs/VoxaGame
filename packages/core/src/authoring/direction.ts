import { DesignConstraintsSchema, DirectionPatchSchema, type PlayDirection } from "@pressmake/protocol";

export const DIRECTION_PATCH_HINT = "Only coreLoop and playDirection can be patched. Use nonblank strings ≤240. New playDirection needs aim, chosen, over, keep. Optional keyFrame, implementation {simulation,presentation,reset}, compare (quick, omit-last, repeat-first or null to clear).";

/** Apply to the latest draft, never to a prompt projection or an earlier revision.
 * Keep unrelated raw fields, including extension data and exact creator wording. */
export function applyDirectionPatch(raw: unknown, input: unknown) {
  const patch = DirectionPatchSchema.safeParse(input);
  if (!patch.success) throw new Error(DIRECTION_PATCH_HINT);
  if (!DesignConstraintsSchema.safeParse(raw).success) throw new Error("Read and repair design-constraints.json before patching direction.");
  const { coreLoop, playDirection } = patch.data;
  const next = { ...raw as Record<string, unknown> };
  // The schema trims strings. Copy unedited notes from the validated source.
  const prior = next.playDirection as PlayDirection | undefined;
  if (coreLoop) next.coreLoop = coreLoop;
  if (playDirection) {
    const merged = { ...prior, ...playDirection };
    if (playDirection.implementation) {
      merged.implementation = { ...prior?.implementation, ...playDirection.implementation };
    }
    if (merged.compare === null) delete merged.compare;
    next.playDirection = merged;
  }
  if (!DesignConstraintsSchema.safeParse(next).success) throw new Error(DIRECTION_PATCH_HINT);
  return next;
}

/** Compact readback for stateless authors. Never reflect unrelated project text. */
export function directionReceipt(design: Record<string, unknown>) {
  const { coreLoop, playDirection } = DesignConstraintsSchema.parse(design);
  return { coreLoop: coreLoop.slice(0, 240), ...(playDirection ? { playDirection } : {}) };
}
