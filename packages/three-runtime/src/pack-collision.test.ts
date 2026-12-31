import * as THREE from "three";
import { expect, it } from "vitest";
import { loadThreeRuntimeCraft, type CollisionXZ, type ObbBody, type ObstaclePrimitive } from "./index.js";

const { resolveObbPair, resolvePackObbCollisions, resolveCompoundObstacle, BreakablePropField } =
  await loadThreeRuntimeCraft(THREE);

function body(x: number, z: number, extra: Partial<ObbBody> = {}): ObbBody {
  return { x, z, yaw: 0, halfWidth: 1, halfLength: 2, ...extra };
}

// Independent oracle: project all four transformed vertices onto each edge normal.
function corners(b: ObbBody) {
  return [-1, 1].flatMap(i => [-1, 1].map(j =>
    new THREE.Vector3(i * b.halfWidth, 0, j * b.halfLength)
      .applyAxisAngle(new THREE.Vector3(0, 1, 0), b.yaw).add(new THREE.Vector3(b.x, 0, b.z))));
}

function expectClear(a: ObbBody, b: ObbBody) {
  const ca = corners(a), cb = corners(b);
  const axes = [ca, cb].flatMap(points => [1, 2].map(i => points[i]!.clone().sub(points[0]!).normalize()));
  const overlap = axes.map(axis => {
    const p = ca.map(v => v.dot(axis)), q = cb.map(v => v.dot(axis));
    return Math.min(Math.max(...p), Math.max(...q)) - Math.max(Math.min(...p), Math.min(...q));
  });
  const depth = Math.min(...overlap);
  expect(depth).toBeLessThan(1e-8);
  return depth;
}

function expectOnEdge(box: ObbBody, point: CollisionXZ) {
  const local = new THREE.Vector3(point.x - box.x, 0, point.z - box.z)
    .applyAxisAngle(new THREE.Vector3(0, 1, 0), -box.yaw);
  expect(Math.max(Math.abs(local.x) / box.halfWidth, Math.abs(local.z) / box.halfLength)).toBeCloseTo(1, 9);
}

it("resolves head-on penetration equally at the shared face without applying a velocity response", () => {
  const a = body(2, 1.75, { vz: -8 }), b = body(2, -1.75, { vz: 3 });
  const hit = resolveObbPair(a, b);
  expect(hit.separated).toBe(true);
  expect(hit.contactPoint?.x).toBeCloseTo(2, 12);
  expect(hit.contactPoint?.z).toBeCloseTo(0, 12);
  expect(hit.normal?.z).toBe(-1);
  expect(hit.penetration).toBeCloseTo(0.5);
  expect(hit.relativeImpactSpeed).toBe(11);
  expect([a.z, b.z, a.vz, b.vz]).toEqual([2, -2, -8, 3]);
  expectClear(a, b);
  expect(resolveObbPair(a, b).separated).toBe(false);
});

it("clips the T-bone seam to the overlapping part of unequal faces", () => {
  const a = body(0, 0), b = body(2.7, 1.75, { yaw: Math.PI / 2, vx: -9, vz: 22 });
  const hit = resolveObbPair(a, b);
  expect(hit.contactPoint?.x).toBeCloseTo(0.85);
  expect(hit.contactPoint?.z).toBeCloseTo(1.375);
  expect(hit.relativeImpactSpeed).toBeCloseTo(9);
  expectClear(a, b);
});

it("reports the touching corner in a rotated side-swipe and ignores separating speed", () => {
  const a = body(0, 0, { vx: -1 }), b = body(2.2, 0.8, { yaw: 0.35, halfLength: 1.5, vz: -12 });
  const hit = resolveObbPair(a, b);
  expect(hit.contactPoint?.z).toBeCloseTo(0.8 + Math.sin(0.35) - 1.5 * Math.cos(0.35));
  expect(hit.relativeImpactSpeed).toBe(0);
  expectOnEdge(a, hit.contactPoint!);
  expectOnEdge(b, hit.contactPoint!);
  expectClear(a, b);
});

it("separates arbitrary yaw pairs, including containment, with a contact on both boundaries", () => {
  for (let i = 0; i < 64; i++) {
    const a = body(12, -5, { yaw: i * 0.31 });
    const b = body(12 + Math.sin(i), -5 + Math.cos(i), { yaw: -i * 0.12, halfLength: 0.75, halfWidth: 0.3 });
    const hit = resolveObbPair(a, b);
    expect(hit.separated).toBe(true);
    expectOnEdge(a, hit.contactPoint!);
    expectOnEdge(b, hit.contactPoint!);
    expectClear(a, b);
  }
});

it.each([0, 0.31])("clears all 15 pairs of a six-body pileup with yaw step %s", step => {
  const bodies = Array.from({ length: 6 }, (_, i) => body(0, 0, { yaw: i * step }));
  const hits = resolvePackObbCollisions(bodies);
  const pairs = new Set(hits.map(hit => hit.a + "-" + hit.b));
  expect(pairs.size).toBe(hits.length);
  for (const hit of hits) {
    expectOnEdge(bodies[hit.a]!, hit.contactPoint);
    expectOnEdge(bodies[hit.b]!, hit.contactPoint);
  }
  for (let i = 0; i < bodies.length; i++) for (let j = i + 1; j < bodies.length; j++) {
    const depth = expectClear(bodies[i]!, bodies[j]!);
    expect(pairs.has(i + "-" + j)).toBe(Math.abs(depth) < 1e-8);
  }
  expect(resolvePackObbCollisions(bodies)).toEqual([]);
});

it("reports the final shared midpoints after multiple sweeps move an entire row", () => {
  const row = Array.from({ length: 6 }, (_, i) => body(i, 0));
  const hits = resolvePackObbCollisions(row);
  expect(hits).toHaveLength(5);
  for (const { a, b, contactPoint } of hits) {
    expect(contactPoint.x).toBeCloseTo((row[a]!.x + row[b]!.x) / 2, 8);
    expect(contactPoint.z).toBeCloseTo(0, 8);
  }
});

const compound: ObstaclePrimitive[] = [
  { kind: "box", x: 0, z: 0, halfWidth: 3, halfLength: 2, yaw: 0 },
  { kind: "cylinder", x: 3, z: 2, radius: 1 },
];

it("passes through empty compound corners and only moves the body at a solid", () => {
  const small = { halfWidth: 0.2, halfLength: 0.2 };
  const clear = body(3.8, -1.5, small);
  expect(resolveCompoundObstacle(clear, compound)).toEqual([]);
  expect(clear).toEqual(body(3.8, -1.5, small));
  const outside = body(-3.1, 0, small);
  expect(resolveCompoundObstacle(outside, compound)[0]?.primitiveIndex).toBe(0);
  expect(outside.x).toBeCloseTo(-3.2);
  const corner = body(3.8, 2.8, small);
  const [hit] = resolveCompoundObstacle(corner, compound);
  expect(hit?.primitiveIndex).toBe(1);
  expect(hit?.contactPoint.x).toBeCloseTo(3 + Math.SQRT1_2);
  expect(hit?.contactPoint.z).toBeCloseTo(2 + Math.SQRT1_2);
  expectOnEdge(corner, hit!.contactPoint);
  expect(resolveCompoundObstacle(corner, compound)).toEqual([]);
});

it("exits a cylinder centered inside a rotated body and a seam between adjacent solids", () => {
  const centered = body(3, 2, { yaw: 0.36 });
  const [hit] = resolveCompoundObstacle(centered, compound.slice(1));
  expect(hit?.penetration).toBeCloseTo(2);
  expectOnEdge(centered, hit!.contactPoint);
  expect(resolveCompoundObstacle(centered, compound.slice(1))).toEqual([]);
  const between = body(0, 0);
  const joined: ObstaclePrimitive[] = [-1, 1].map(x =>
    ({ kind: "box", x, z: 0, yaw: 0, halfWidth: 1, halfLength: 2 }));
  const contacts = resolveCompoundObstacle(between, joined);
  expect(contacts).toHaveLength(1);
  expectOnEdge(between, contacts[0]!.contactPoint);
  expect(Math.abs(contacts[0]!.contactPoint.x)).toBeCloseTo(2);
  expect(resolveCompoundObstacle(between, joined)).toEqual([]);
});

it.each(["fence", "pole", "barrier"] as const)("breaks a %s exactly once at threshold and resets deterministically", kind => {
  const field = new BreakablePropField([{ kind, id: "p", collider: compound[1]!, breakSpeed: 4 }]);
  const approach = (vx: number) => body(1.25, 2, { vx, vz: 20 });
  const slow = approach(3.99);
  expect(field.resolve(slow)[0]).toMatchObject({ state: "intact", debrisVelocity: null });
  expect(slow.x).toBeCloseTo(1);
  const fast = approach(4);
  const impact = field.resolve(fast);
  expect(fast.x).toBe(1.25);
  expect(impact[0]).toMatchObject({ kind, state: "broken", relativeImpactSpeed: 4,
    contactPoint: { x: 2, z: 2 }, debrisVelocity: { x: 4, y: 2, z: 0 } });
  expect(field.resolve(fast)).toEqual([]);
  field.reset();
  expect(field.state("p")).toBe("intact");
  expect(field.resolve(approach(4))).toEqual(impact);
});
