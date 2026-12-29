import { deepStrictEqual } from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { SplineRoadTrack, type RoadSample } from "./arcade-car-physics.js";

// Independent unhinted scan. All arc gaps are zero, so the first winner
// survives until a later segment improves squared distance by more than 1e-8.
function linearProjection(track: SplineRoadTrack, x: number, z: number, height?: number): RoadSample {
  const frames = track.getFrames();
  let bestS = 0, bestDistance = Infinity;
  for (let i = 0; i < frames.length - (track.closed ? 0 : 1); i++) {
    const a = frames[i]!;
    const b = frames[(i + 1) % frames.length]!;
    const dx = b.x - a.x, dz = b.z - a.z;
    const lengthSq = dx * dx + dz * dz;
    if (lengthSq < 1e-12) continue;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / lengthSq));
    const px = x - (a.x + dx * t), pz = z - (a.z + dz * t);
    const lateral = (-dz * px + dx * pz) / Math.sqrt(lengthSq);
    const deck = a.y + (b.y - a.y) * t + Math.sin(a.bank + (b.bank - a.bank) * t) * lateral;
    const distance = px * px + pz * pz + (height === undefined ? 0 : (height - deck) ** 2);
    if (distance < bestDistance - 1e-8) {
      bestDistance = distance;
      bestS = a.s + ((i + 1 === frames.length ? track.totalLength : b.s) - a.s) * t;
    }
  }
  const road = track.sampleAtS(bestS);
  return track.sampleAtS(bestS, (x - road.centerX) * road.rightX + (z - road.centerZ) * road.rightZ);
}

function check(track: SplineRoadTrack, x: number, z: number, height?: number) {
  deepStrictEqual(track.projectPoint(x, z, undefined, height), linearProjection(track, x, z, height));
}

const figureEight = Array.from({ length: 16 }, (_, i) => {
  const t = 2 * Math.PI * i / 16;
  return { x: 200 * Math.sin(t), z: 140 * Math.sin(2 * t), y: 4 * Math.cos(t), bank: 0.13 * Math.sin(2 * t) };
});

describe("unhinted road projection matches every field of the linear scan", () => {
  it.each([384, 2048, 4096])("projects a grid across a closed %i-segment figure eight", count => {
    const track = new SplineRoadTrack({ points: figureEight, samplesPerSegment: count / 16 });
    expect(track.getFrames()).toHaveLength(count);
    for (let i = 0; i < 50; i++) {
      for (let j = 0; j < 50; j++) check(track, i * 10 - 250, j * 8 - 200);
    }
    for (const { x, z } of track.getFrames().filter((_, i) => i % 31 === 0)) check(track, x, z);
    expect(track.projectPoint(0, 0).s).toBe(0);
    check(track, 0, 0, -4);
    expect(track.projectPoint(0, 0, undefined, -4).centerY).toBe(-4);
  });

  it("preserves the earliest deck, exact seam and tolerance chains on stacked hairpins", () => {
    for (const offsets of [[0, 0, 0], [0.00012, 0.00008, 0], [0.00008, 0, 0]]) {
      const points = offsets.flatMap((z, deck) =>
        [-100, -50, 50, 100].map(x => ({ x: deck % 2 ? -x : x, y: deck * 10, z })));
      const track = new SplineRoadTrack({ points, closed: false, samplesPerSegment: 32 });
      for (const x of [-110, -50, -3, 0, 1, 50, 110]) {
        for (const z of [-1, 0, 1e-12, 0.0001, 2]) check(track, x, z);
      }
      check(track, 0, 0, 20);
      expect(track.projectPoint(0, 0).centerY).toBe(offsets[0]! > 0.0001 ? 20 : 0);
    }
  });

  it("handles short open tracks, repeated points, vertical runs and empty XZ leaves", () => {
    for (const xs of [[-2, 0, 3, 5], [0, 1, 1, 1, 1, 1, 4, 10], [0, 0, 0, 0, 0]]) {
      for (const steps of [8, 25]) {
        const points = xs.map((x, i) => ({ x, y: xs.at(-1) === 0 ? i : 0, z: x * x }));
        const track = new SplineRoadTrack({ points, closed: false, samplesPerSegment: steps });
        for (const x of [-20, 0, 0.99, 1, 1.01, 3, 9, 11]) check(track, x, x * x);
      }
    }
  });

  it.each([1e-13, 1e-7, 1e9, 1e17, 1e120, 1e160])("handles scale %g and large translations", scale => {
    const points = figureEight.map(({ x, z, ...rest }) => ({
      ...rest, x: (x + 1e4) * scale, z: (z - 2e4) * scale,
    }));
    const track = new SplineRoadTrack({ points });
    for (const { x, z } of points) {
      check(track, x, z);
      check(track, x + scale * 1.25, z - scale * 7);
    }
    check(track, 0, 0);
    check(track, 1e200, -1e280);
  });
});
