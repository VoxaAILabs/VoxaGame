import { describe, expect, it } from "vitest";
import * as T from "three";
import {
  ContactBus, createActorAnimationGraph, createHumanoidPoseController, createProceduralSculptBuilder,
  createSocketFollower, createTwoBoneContact, retargetMotionClip, solveTwoBoneIk,
} from "./index.js";

const v = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
const q = () => new T.Quaternion();
function chain(scale = 1, bone = false) {
  const root = new T.Group();
  const Node = bone ? T.Bone : T.Group;
  const a = new Node(), b = new Node(), c = new Node();
  root.add(a); a.add(b); b.add(c);
  root.position.set(3, -2, 4);
  root.rotation.set(0.8, -1, 0.2);
  root.scale.setScalar(scale);
  b.position.set(0, 1, 0);
  c.position.set(0, 0, 0.85);
  a.rotation.z = 0.8;
  b.rotation.x = 0.2;
  return { root, a, b, c };
}

describe("world contacts", () => {
  it.each([0.0001, 0.1, 1, 50])("tracks a moving tool and places it without a reparent at scale %f", scale => {
    const { root, a, b, c } = chain(scale, scale > 0.5);
    const socket = new T.Group(), prop = new T.Group(), carrier = new T.Group();
    carrier.position.set(-3, 2, 5); carrier.rotation.y = 0.6; carrier.scale.setScalar(scale * 2);
    carrier.add(prop);
    const grip = v(0, -0.1, 0.2);
    const follower = createSocketFollower(prop, grip);
    const offset = v(0.05, 0, 0);
    const solve = createTwoBoneContact(a, b, c);
    for (let i = 0; i < 120; i++) {
      const time = i / 120;
      socket.position.copy(root.localToWorld(v(0.7, Math.cos(time * 5), 0.35)));
      socket.rotation.y = time;
      const report = solve.solve({ target: socket, offset, pole: v(0, 0, 1) });
      expect(report.reachable).toBe(true);
      expect(report.errorWorld).toBeLessThan(1e-8 * scale + 1e-12);
      expect(c.getWorldQuaternion(q()).angleTo(socket.quaternion)).toBeLessThan(1e-6);
      expect(i ? follower.update() : follower.hold(c)).toBe(true);
      expect(prop.localToWorld(grip.clone()).distanceTo(c.getWorldPosition(v()))).toBeLessThan(1e-9);
    }
    follower.release();
    const placed = prop.getWorldPosition(v());
    a.rotation.x += 1;
    expect(follower.update()).toBe(false);
    expect(prop.getWorldPosition(v()).distanceTo(placed)).toBe(0);
    expect(prop.parent).toBe(carrier);
    expect(follower.hold(prop)).toBe(false);
  });

  it("keeps a consistent bend through a pole, solves under nonuniform carrier scale and rejects invalid links", () => {
    const { root, a, b, c } = chain();
    root.scale.set(2, 0.1, 3);
    const contact = createTwoBoneContact(a, b, c);
    root.updateMatrixWorld(true);
    const pole = v(1, 0, 0).transformDirection(root.matrixWorld);
    const before = b.position.clone();
    let previous: T.Vector3 | undefined;
    for (let i = -20; i <= 20; i++) {
      const target = root.localToWorld(v(1, i / 500, 0));
      expect(contact.solve({ target, pole }).errorWorld).toBeLessThan(1e-9);
      const elbow = b.getWorldPosition(v());
      if (previous) expect(elbow.distanceTo(previous)).toBeLessThan(0.01);
      previous = elbow;
    }
    expect(before).toEqual(b.position);
    const far = root.localToWorld(v(4));
    const unreachable = contact.solve({ target: far });
    expect(unreachable.reachable).toBe(false);
    expect(unreachable.errorWorld).toBeCloseTo((4 - 1.85) * 2, 8);
    const saved = a.quaternion.clone();
    expect(contact.solve({ target: v(NaN) }).applied).toBe(false);
    expect(contact.solve({ target: b }).applied).toBe(false);
    a.scale.x = 2;
    expect(contact.solve({ target: far }).applied).toBe(false);
    expect(a.quaternion.toArray()).toEqual(saved.toArray());
    expect(solveTwoBoneIk(v(), v(0, 1), v(0, 2), v()).endWorld).toEqual(v());
  });

  it("locks the existing pose controller when its board pole is parallel to the target", () => {
    const actor = new T.Group();
    for (const side of ["l", "r"]) {
      const { a, b, c } = chain(1, true);
      a.name = "thigh_" + side; b.name = "calf_" + side; c.name = "foot_" + side;
      b.position.set(0, -1, 0); c.position.copy(b.position);
      actor.add(a);
    }
    const controller = createHumanoidPoseController(actor);
    controller.root.scale.setScalar(3);
    expect(controller.enforceFootLock(v(0, 0, -1), v(0, 0, -1))).toBeLessThan(1e-9);
  });
});

it("retargets rest-relative rotation and translated channels across different hierarchies", () => {
  const src = chain(1, true), dst = chain(0.1);
  src.b.name = "joint";
  dst.a.name = dst.b.name = "duplicate";
  dst.a.rotation.set(0, -0.8, 0.4);
  dst.b.rotation.set(0.4, 0.3, 0.5);
  dst.b.position.set(0.5, 2, 0);
  const rest = dst.b.quaternion.clone();
  const delta = q().setFromAxisAngle(v(0, 0, 1), 1.1);
  const source = new T.AnimationClip("lift", 1, [
    new T.QuaternionKeyframeTrack("joint.quaternion", [0, 1], [...src.b.quaternion.toArray(), ...delta.clone().multiply(src.b.quaternion).toArray()]),
    new T.VectorKeyframeTrack("joint.position", [0, 1], [0, 1, 0, 0, 1.2, 0]),
  ]);
  const mapping = [{ source: src.b, target: dst.b, translationScale: 10 }];
  const clip = retargetMotionClip(source, src.root, dst.root, mapping);
  const graph = createActorAnimationGraph(dst.root, [clip], { initialState: null });
  graph.transitionTo("lift", { loop: false });
  graph.update(0);
  expect(dst.b.quaternion.angleTo(rest)).toBeLessThan(1e-6);
  graph.update(1);
  const change = dst.a.quaternion.clone().multiply(dst.b.quaternion).multiply(rest.invert()).multiply(dst.a.quaternion.clone().invert());
  expect(change.normalize().angleTo(src.a.quaternion.clone().multiply(delta).multiply(src.a.quaternion.clone().invert()))).toBeLessThan(1e-6);
  expect(dst.b.position.distanceTo(v(0.5, 2, 0))).toBeCloseTo(2, 5);
  expect(source.tracks[0]!.name).toBe("joint.quaternion");
  expect(retargetMotionClip(source, src.root, dst.root, [{ source: src.b, target: dst.b }]).tracks).toHaveLength(1);
  expect(() => retargetMotionClip(source, src.root, dst.root, [...mapping, ...mapping])).toThrow(/Ambiguous/);
});

function makeGraph() {
  const bus = new ContactBus(), node = new T.Group();
  const clip = (name: string, length: number, x: number) => new T.AnimationClip(name, length, [
    new T.VectorKeyframeTrack(".position", [0, length], [0, 0, 0, x, 0, 0]),
  ]);
  const anchor = new T.Group();
  node.add(anchor);
  const graph = createActorAnimationGraph(node, [clip("idle", 1, 0), clip("move", 1, 2), clip("faster", 0.6, 3)], {
    bus, onSample: time => { anchor.position.y = time; },
  });
  return { graph, bus, node, anchor };
}
it("samples exact constrained contact poses across skipped ticks and stops stale event dispatch", () => {
  const { graph, bus, anchor } = makeGraph();
  const contact = { kind: "land", anchor } as const;
  graph.playOneShot("move", { fadeIn: 0, returnTo: null, events: [
    { at: 0.4, name: "second", contact }, { at: 0.2, name: "first", contact },
    { at: 0.7, name: "abort", callback: () => graph.cancelOneShot(0) },
    { at: 0.75, name: "invalidated", contact },
  ] });
  graph.update(0.85);
  expect(bus.recent()).toMatchObject([{ tag: "first", tick: 12 }, { tag: "second", tick: 24 }]);
  expect(bus.recent()[0]!.position[0]).toBeCloseTo(0.4);
  expect(bus.recent()[1]!.position[1]).toBeCloseTo(0.4);
});
it("redirects an unfinished blend without a weight jump and preserves loop phase", () => {
  const { graph, node } = makeGraph();
  graph.transitionTo("move", { fadeSec: 1 });
  graph.update(0.4);
  const previous = node.position.x;
  graph.transitionTo("idle", { fadeSec: 0.6 });
  graph.update(0.00001);
  expect(Math.abs(previous - node.position.x)).toBeLessThan(0.0001);
  graph.transitionTo("faster", { syncPhase: true });
  expect(graph.getAction("faster")!.time).toBeCloseTo(0.4 * 0.6, 4);
  graph.update(0.25);
  expect(graph.getAction("faster")!.getEffectiveWeight()).toBe(1);
});

it("fits shared mirrored carriers, rejects distant transfers and switches prop-local pads without popping", () => {
  const { root, a, b, c } = chain();
  const source = new T.Group(), dest = new T.Group(), tool = new T.Group();
  root.add(source, dest, tool);
  root.scale.set(-2, 3, 0.4);
  source.position.set(0.8, 0.5, 0);
  source.rotation.z = 0.7;
  const pad = v(-.1, .02, .01);
  const limb = createTwoBoneContact(a, b, c);
  const lock = limb.solve({ target: source, offset: pad });
  expect(lock.applied && lock.errorWorld).toBeLessThan(1e-8);
  tool.scale.set(.8, 1.2, 1);
  const grip = v(-.25);
  const follower = createSocketFollower(tool, grip);
  expect(follower.hold(source)).toBe(true);
  const second = { grip: v(.25), maxGapWorld: 1e-7, maxAngle: 1e-6 };
  expect(follower.hold(dest, second)).toBe(false);
  source.position.y += .23;
  expect(follower.update()).toBe(true);
  expect(tool.localToWorld(grip.clone()).distanceTo(source.getWorldPosition(v()))).toBeLessThan(1e-9);
  dest.position.copy(second.grip).applyMatrix4(tool.matrix);
  dest.rotation.z = 0.4;
  expect(follower.hold(dest, second)).toBe(false);
  dest.quaternion.copy(tool.quaternion);
  const before = tool.getWorldPosition(v());
  expect(follower.hold(dest, second)).toBe(true);
  expect(tool.getWorldPosition(v()).distanceTo(before)).toBeLessThan(1e-9);
  dest.rotation.x += .3;
  source.position.x -= .5;
  expect(follower.update()).toBe(true);
  expect(follower.measure(dest, second)?.gapWorld).toBeLessThan(1e-9);
  dest.scale.y = 0;
  const last = tool.position.clone();
  expect(follower.update()).toBe(false);
  expect(tool.position).toEqual(last);
  follower.release();
  expect(follower.update()).toBe(false);
  expect(follower.hold(source)).toBe(true);
});

it("respects authored flexion stops without translating or stretching links even at a fold", () => {
  const { root, a, b, c } = chain(2);
  const limb = createTwoBoneContact(a, b, c);
  const pre = [a, b, c].map(node => node.position.clone());
  for (const x of [0, 0.01, 1.4, 4, 0]) {
    const result = limb.solve({ target: root.localToWorld(v(x)), bend: [0.4, 1.7], pole: v(0, 1) });
    expect(result.applied).toBe(true);
    expect(result.reachable).toBe(x === 1.4);
    const first = b.getWorldPosition(v()).sub(a.getWorldPosition(v()));
    const second = c.getWorldPosition(v()).sub(b.getWorldPosition(v()));
    expect(first.angleTo(second)).toBeGreaterThanOrEqual(.4 - 1e-7);
    expect(first.angleTo(second)).toBeLessThanOrEqual(1.7 + 1e-7);
    expect([a.position, b.position, c.position]).toEqual(pre);
  }
  expect(limb.solve({ target: v(), bend: [2, 1] }).applied).toBe(false);
  limb.reset();
});

it("samples a replacement clip at its own boundary inside the original update, even after re-entry", () => {
  const { graph, node } = makeGraph();
  const poses: number[] = [];
  const sample = () => { poses.push(node.position.x); };
  graph.playOneShot("move", { fadeIn: 0, returnTo: null, events: [
    { name: "transfer", at: .25, callback() {
      graph.update(1);
      graph.playOneShot("move", { fadeIn: 0, returnTo: null,
        events: [{ name: "receive", at: .3, callback: sample }] });
    } },
    { name: "stale", at: .4, callback: sample },
  ] });
  graph.update(.9);
  expect(poses).toEqual([.6]);
  expect(node.position.x).toBeCloseTo(1.3);
  graph.playOneShot("move", { fadeIn: 0, returnTo: null, events: [
    { name: "interrupt", at: .1, callback() { graph.stopAll(); } },
  ] });
  graph.update(1);
  expect(graph.getTelemetry().isOneShotActive).toBe(false);
});

it("detects a crossing even with every vertex outside, distinguishes an invalid range and follows pose changes", () => {
  const prop = new T.Group(), root = new T.Group(), geo = new T.BufferGeometry();
  root.add(prop);
  root.scale.set(-1, 3, .2);
  root.rotation.set(.2, -.3, .45);
  root.position.set(-5, 4, 32);
  geo.setAttribute("position", new T.Float32BufferAttribute([-2,-2,0, 2,-2,0, 0,2,0, -2,-2,1, 2,-2,1, 0,2,1], 3));
  geo.setIndex([3,4,5,0,1,2]);
  const mesh = new T.Mesh(geo);
  root.add(mesh);
  const inner = new T.Box3(v(-.1,-.1,-.1), v(.1,.1,.1));
  const follower = createSocketFollower(prop);
  expect(follower.inspectPad(mesh, inner)).toEqual({ checked: 2, overlaps: 1, firstTriangle: 1 });
  expect(follower.inspectPad(mesh, inner, { start: 0, count: 3 })?.overlaps).toBe(0);
  expect(follower.inspectPad(mesh, inner, { start: 2, count: 3 })).toBeNull();
  mesh.position.z = .5;
  expect(follower.inspectPad(mesh, inner)?.overlaps).toBe(0);
  prop.scale.z = 0;
  expect(follower.inspectPad(mesh, inner)).toBeNull();
});

it("syncs SkinnedMesh bone and bindMatrixInverse transforms inside inspectPad after wrist turns and updates prop child sockets", () => {
  const b = createProceduralSculptBuilder({ bakeAO: false, verticalShading: false });
  b.addChain({ id: "limb", joints: [0, .4], rings: [[0, .08], [.4, .08], [.9, .08]], color: 0xffffff, sides: 8 });
  const rig = b.build({ materialMode: "standard" });
  rig.root.updateMatrixWorld(true);

  const carrier = new T.Group(), socket = new T.Group(), prop = new T.Group(), childMount = new T.Group();
  childMount.position.set(0, .3, 0);
  prop.add(childMount);
  carrier.add(prop);
  socket.position.set(1.5, 1, -2);
  socket.rotation.y = 0.7;

  const follower = createSocketFollower(prop);
  expect(follower.hold(socket)).toBe(true);
  // Child socket matrixWorld is immediately up-to-date after hold/update without manual traversal.
  const expectedChild = childMount.position.clone().applyMatrix4(prop.matrixWorld);
  expect(v().setFromMatrixPosition(childMount.matrixWorld).distanceTo(expectedChild)).toBeLessThan(1e-7);

  // Move and rotate wrist root AND bend distal bone WITHOUT manually calling rig.root.updateMatrixWorld(true).
  rig.root.position.set(1.5, 1, -2);
  rig.root.rotation.z = Math.PI / 2;
  rig.bones.limb_1!.rotation.x = 0.6;
  const inner = new T.Box3(v(-.9, -.3, -.3), v(.1, .3, .6));
  const beforeSync = follower.inspectPad(rig.mesh, inner, rig.parts.limb);
  rig.root.updateMatrixWorld(true);
  const afterSync = follower.inspectPad(rig.mesh, inner, rig.parts.limb);
  expect(beforeSync).not.toBeNull();
  expect(beforeSync).toEqual(afterSync);
  expect(beforeSync!.overlaps).toBeGreaterThan(0);
  rig.dispose();
});
