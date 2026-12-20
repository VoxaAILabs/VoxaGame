import { describe, expect, it } from "vitest";
import { PartStudySchema, rankPartStudies, type PartStudy } from "./scene-audit.js";

const base: PartStudy = {
  version: 1, method: "depth-grid", partial: false,
  parts: [{
    key: "p00112233", share: .1, distance: .65, bounds: [.1, .2, .7, .6],
    visibleTriangles: 8, dominantFace: .4, edgeShare: .2, priority: .3, cues: ["focal"],
  }],
};
const p = base.parts[0]!;

describe("part study observations", () => {
  it("keeps the peak crop linked to its own frame and includes transient parts", () => {
    const moving = { ...p, share: .25, bounds: [.5, .5, 1, 1] as typeof p.bounds };
    const transient = { ...p, key: "p11335577", priority: .95 };
    const rows = rankPartStudies([base, { ...base, parts: [moving, transient] }, base]);
    expect(rows[0]).toMatchObject({ key: transient.key, peakIndex: 1, seen: 1 });
    expect(rows[1]).toMatchObject({ bounds: moving.bounds, peakIndex: 1, seen: 3, share: .25 });
    expect(rows[1]!.meanShare).toBeCloseTo(.15);
    expect(rankPartStudies([])).toEqual([]);
  });
  it("rejects duplicate identities, text channels, invalid crops and double attribution", () => {
    expect(PartStudySchema.safeParse(base).success).toBe(true);
    for (const parts of [[p, p], [{ ...p, name: "untrusted" }], [{ ...p, cues: ["unknown"] }],
      [{ ...p, bounds: [.5, 0, .5, 1] }], [{ ...p, distance: Infinity }],
      [p, { ...p, key: "p11335577", share: .91 }]]) {
      expect(PartStudySchema.safeParse({ ...base, parts }).success).toBe(false);
    }
  });
  it("measures screen change without inferring patch persistence", () => {
    const moved = { ...p, bounds: [.2, .2, .8, .6] as typeof p.bounds };
    const patch = { ...p, key: "p22335577", cues: ["patch"] as typeof p.cues };
    const rows = rankPartStudies([{ ...base, parts: [p, patch] }, { ...base, parts: [moved, patch] }]);
    expect(rows.find(r => r.key === p.key)?.displacement).toBeCloseTo(.1);
    expect(rows.find(r => r.key === p.key)?.residency).toBe(1);
    expect(rows.filter(r => r.key === patch.key).map(r => r.seen)).toEqual([1]);
  });
  it("never promotes a repeated untracked background as a transient interaction", () => {
    const background = { ...p, share: .16, priority: .5, cues: ["patch"] as typeof p.cues };
    const foreground = { ...p, key: "p44556677", share: .02, priority: .49 };
    const rows = rankPartStudies(Array.from({ length: 8 }, (_, i) =>
      ({ ...base, parts: i === 3 ? [background, foreground] : [background] })));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ key: foreground.key, seen: 1, peakIndex: 3 });
    expect(rows[1]).toMatchObject({ key: background.key, seen: 1 });
  });
});
