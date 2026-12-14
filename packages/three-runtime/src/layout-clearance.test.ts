import { CatmullRomCurve3, Vector3 } from "three";
import { expect, it } from "vitest";
import { createLayoutClearance, overlapsRoadFootprints } from "./layout-clearance.js";

it("reserves both arch feet before dressing a 1,481 m closed road, including the 930 m collision", () => {
  const curve = new CatmullRomCurve3([
    [0,0,56],[0,0,0],[0,0,-84],[0,0,-172],[65,1.2,-252],[168,4.6,-264],[258,7.6,-210],
    [308,7.8,-112],[324,4.4,8],[284,1.8,128],[196,0.5,224],[82,0.2,248],[-28,0,212],
    [-80,0,148],[-36,0,102],
  ].map(p => new Vector3(...p)), true);
  const length = curve.getLength();
  expect(length).toBeCloseTo(1481.53, 1);
  const pts = Array.from({ length: 720 }, (_, i) => curve.getPointAt(i / 720));
  const tangent = pts.map((_, i) => pts[(i+1)%720]!.clone().sub(pts[(i+719)%720]!).normalize());
  const layout = createLayoutClearance({ length, roadHalfWidth: 8.6, sampleSpacing: length / 720,
    sampleAtS(s) {
      const f = s / length * 720, i = Math.floor(f);
      const lerp = (a: Vector3[]) => a[i]!.clone().lerp(a[(i+1)%720]!, f-i);
      const { x, z } = lerp(pts), t = lerp(tangent);
      return { x, z, tx: t.x, tz: t.z };
    },
  });
  for (const s of [175, 488, 930]) for (const side of [-1, 1]) {
    layout.reserve({ id: "arch", s, offset: side * 10.7, length: 9, width: 3.4, keepOut: 1 });
  }
  for (const side of [-1, 1]) {
    for (let s = 0; s < length; s += 26) {
      layout.placeWithClearance({ id: "shop", s, offset: side * 18, length: 22, width: 10.5, margin: 0.2 });
    }
    for (let s = 18; s < length; s += 38) {
      const lamp = layout.placeWithClearance({ id: "lamp", s, offset: side * 9.85, length: 1.6, width: 1.4, margin: 0.15 });
      if (s === 930 || s === 170) expect(lamp?.s).not.toBe(s);
    }
  }
  const objects = layout.placements, strips = layout.roadStrips;
  expect(objects.filter(p => p.id === "shop").length).toBeGreaterThan(70);
  expect(objects.filter(p => p.id === "lamp").length).toBeGreaterThan(68);
  const intersections = objects.flatMap((p, i) =>
    [...objects.slice(i+1), ...strips].filter(q => overlapsRoadFootprints(p, q)));
  expect(intersections).toHaveLength(0);
});

it("handles seam keep-outs, distant hairpins, rotated footprints and invalid dimensions", () => {
  const layout = createLayoutClearance({ length: 100, sampleAtS: s => ({ x: 0, z: s % 50, tx: 0, tz: 1 }) });
  const prop = { id: "portal", s: 1, offset: 5, length: 2, width: 2, keepOut: 3 };
  layout.reserve(prop);
  expect(layout.placeWithClearance({ ...prop, s: 99 }, [0])).toBeNull();
  expect(layout.placeWithClearance({ ...prop, s: 51, offset: 8, length: 5, yaw: Math.PI/2 }, [0])).toBeNull();
  expect(layout.placeWithClearance({ ...prop, s: 99, offset: -5 }, [0])).toBeTruthy();
  expect(() => layout.reserve({ ...prop, width: NaN })).toThrow();
});
