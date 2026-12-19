import { z } from "zod";

const unit = z.number().finite().min(0).max(1);
const key = z.string().regex(/^p[0-9a-f]{8}$/);
const cue = z.enum([
  "camera-linked", "focal", "input", "near-clipped", "instance", "surface-source",
  "range-hint", "island", "custom-shader", "mapped", "relief", "vertex-color",
  "skinning", "morph", "joint-attribute", "layered", "neighbour", "edge-clipped",
  "depth-switch", "patch",
]);

/** A local inspection candidate, not an asset identity, a quality score, or contact proof.
 * key is a best-effort structural match within one artifact. bounds are normalized
 * canvas left/top/right/bottom. share counts surviving grid samples, not box area. */
export const PartObservationSchema = z.object({
  key,
  bounds: z.tuple([unit, unit, unit, unit]).refine(([l, t, r, b]) => l < r && t < b),
  share: unit.positive(),
  /** Median forward distance in scene units. */
  distance: z.number().finite().positive(),
  /** Faces that own a sample, and the fraction of this region owned by its largest face. */
  visibleTriangles: z.number().int().positive().max(65536),
  dominantFace: unit.positive(),
  /** Fraction of this region's samples on its visible boundary. */
  edgeShare: unit,
  /** depth-switch means two visible surfaces reverse depth order across a
   * sampled edge, not collision proof. A patch may have no persistent key. */
  cues: z.array(cue).max(cue.options.length),
  priority: unit,
}).strict();

export const PartStudySchema = z.object({
  version: z.literal(1),
  method: z.literal("depth-grid"),
  grid: z.tuple([z.number().int().min(1).max(128), z.number().int().min(1).max(128)]).optional(),
  /** Incomplete draw coverage, unknown vertex transforms or unsupported layers. */
  partial: z.boolean(),
  parts: z.array(PartObservationSchema).max(16),
}).strict().refine(s =>
  new Set(s.parts.map(p => p.key)).size === s.parts.length &&
  s.parts.reduce((total, p) => total + p.share, 0) <= 1.0001,
  "Exposure must not count one sample twice");
export type PartStudy = z.infer<typeof PartStudySchema>;
export type PartObservation = z.infer<typeof PartObservationSchema>;

/** Rank within one artifact and action. Preserve the actual peak crop and frame index.
 * seen and meanShare refer to retained observations, not continuous time or proof of
 * absence in other frames. Distinct actions should be ranked separately. */
export function rankPartStudies(studies: readonly PartStudy[]) {
  const rows = new Map<string, {
    peak: PartObservation; peakIndex: number; seen: number; total: number; maxPriority: number;
    first: PartObservation; displacement: number;
  }>();
  studies.forEach(({ parts }, index) => {
    for (const part of parts) {
      // A patch is view-dependent. It must not imply that a particular
      // semantic part persisted over time or across camera cuts.
      const key = part.cues.includes("patch") ? index + ":" + part.key : part.key;
      let row = rows.get(key);
      if (!row) {
        row = { peak: part, peakIndex: index, seen: 0, total: 0, maxPriority: 0, first: part, displacement: 0 };
        rows.set(key, row);
      }
      if (part.share > row.peak.share) {
        row.peak = part;
        row.peakIndex = index;
      }
      row.seen++;
      const [l, t, r, b] = part.bounds;
      const [x, y, x2, y2] = row.first.bounds;
      row.displacement = Math.max(row.displacement, Math.hypot(l + r - x - x2, t + b - y - y2) / 2);
      row.total += part.share;
      row.maxPriority = Math.max(row.maxPriority, part.priority);
    }
  });
  const ranked = [...rows.values()].map(({ peak, peakIndex, seen, total, maxPriority, displacement }) => {
    const meanShare = total / studies.length;
    const residency = seen / studies.length;
    // Keep brief, high impact exposures competitive with continuously visible geometry.
    const rise = peak.cues.includes("patch") ? 0 : Math.sqrt(Math.max(0, peak.share - meanShare));
    // Screen displacement includes camera and occlusion changes. Do not
    // interpret it as animation, deformation or validated input response.
    const priority = .72 * maxPriority + .06 * Math.sqrt(meanShare) + .05 * residency * maxPriority +
      .12 * rise / (.1 + rise) + .05 * displacement / (.25 + displacement);
    return { ...peak, peakIndex, seen, residency, meanShare, displacement, priority };
  }).sort((a, b) => b.priority - a.priority || b.share - a.share);
  // Deduplicate repeated crop suggestions even for fallback patches. Keeping the
  // best actual view does not justify assigning residence to an unstable patch.
  const kept = new Set<string>();
  return ranked.filter(part => {
    if (kept.has(part.key)) return false;
    kept.add(part.key);
    return true;
  });
}
