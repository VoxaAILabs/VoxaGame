import { describe, expect, it } from "vitest";
import * as T from "three";
import {
  ContactBus, createActorAnimationGraph, createHumanoidPoseController, createSocketFollower,
  createTwoBoneContact, retargetMotionClip, solveTwoBoneIk,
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
