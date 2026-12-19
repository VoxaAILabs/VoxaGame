import { describe, expect, it } from "vitest";
import { anchorPoint2D, createAssetStudy, createMotionTimeline, createStageDirectEditBridge, pinAnchor2D } from "./index.js";

describe("asset study", () => {
  it("uses actual bridge projections once per tick, including absence, and respects explicit picks", () => {
    const study = createAssetStudy();
    let tick = 0;
    const bridge = createStageDirectEditBridge({
      getStateSummary: () => ({ sceneId: "stage", tick, seed: 9, phase: "playing" }),
      getObjects: () => [
        { objectId: "diagram", kind: "panel", label: "Diagram", visible: tick === 0, screenBounds: { x: -0.2, y: 0, w: 1, h: 1 } },
        { objectId: "wheel", kind: "dial", label: "Wheel", screenBounds: { x: 0, y: 0.5, w: 0.4, h: 0.6 } },
      ],
      assetStudy: study,
    });
    for (; tick < 12; tick++) { bridge.buildProjection(); bridge.buildProjection(); }
    expect(study.rank()[0]).toMatchObject({ objectId: "wheel", frames: 12, frequency: 1, peak: 0.2 });
    expect(study.rank()[1]!.mean).toBeCloseTo(0.8 / 12);
    study.mark("diagram", "interaction"); study.mark("diagram", "contact");
    expect(study.rank()[0]!.objectId).toBe("diagram");
    expect(study.rank("wheel")[0]!.objectId).toBe("wheel");
    expect(study.rank("missing")[0]!.frames).toBe(0);
    study.reset();
    expect(study.rank()).toEqual([]);
  });
});

it("pins a mirrored rotating sprite and rejects a corrupt target without mutating the pose", () => {
  const frame = { x: 1, y: 5, scaleX: -1.8, scaleY: 0.33, rotation: 0, pivot: { x: 3, y: 4 } };
  const socket = { x: 23, y: -10 };
  for (let i = 0; i < 90; i++) {
    frame.rotation = i * 0.055;
    const target = { x: i * 3, y: 25 };
    expect(pinAnchor2D(frame, socket, target)).toBe(true);
    const p = anchorPoint2D(frame, socket);
    expect(Math.hypot(p.x - target.x, p.y - target.y)).toBeLessThan(1e-12);
  }
  const before = { ...frame };
  expect(pinAnchor2D(frame, socket, { x: NaN, y: 0 })).toBe(false);
  expect(frame).toEqual(before);
});

it("samples and fires in order over multiple wraps, including coincident endpoints", () => {
  let phase = 0;
  const log: string[] = [];
  const timeline = createMotionTimeline({
    duration: 2, loop: true, markers: [{ at: 1, name: "release" }, { at: 0, name: "lift" }, { at: 0.25, name: "lock" }],
    sample: value => { phase = value; },
    fire: (marker, cycle) => log.push(cycle + marker.name + phase),
  });
  timeline.advance(0);
  timeline.advance(0.5);
  timeline.advance(4);
  expect(log).toEqual(["0lift0", "0lock0.25", "0release1", "1lift0", "1lock0.25", "1release1", "2lift0", "2lock0.25"]);
  timeline.reset();
  timeline.advance(NaN);
  expect(timeline.elapsed).toBe(0);
});

it("cancels the remaining interval when a marker resets the timeline", () => {
  const fired: string[] = [];
  const timeline = createMotionTimeline({
    duration: 1, markers: [{ at: 0.3, name: "stop" }, { at: 0.5, name: "finish" }],
    sample() {}, fire(marker) { fired.push(marker.name); timeline.reset(); },
  });
  timeline.advance(1);
  expect(fired).toEqual(["stop"]);
  expect(timeline.elapsed).toBe(0);
});

it("never defers a fixed-step contact by one tick over long runs", () => {
  const ticks: number[] = [];
  let tick = 0;
  const clock = createMotionTimeline({
    duration: 1, loop: true, markers: [{ at: 0.1, name: "press" }, { at: 1, name: "release" }],
    sample() {}, fire() { ticks.push(tick); },
  });
  for (tick = 1; tick <= 60_000; tick++) clock.advance(1 / 60);
  expect(ticks).toEqual(Array.from({ length: 1000 }, (_, cycle) => [cycle * 60 + 6, cycle * 60 + 60]).flat());
});

it("separates a brief presentation from sustained exposure without counting a duplicate tick", () => {
  let action = "travel";
  const study = createAssetStudy({ action: () => action });
  const visible = (objectId: string) => ({ objectId, screenBounds: { x: 0, y: 0, w: 1, h: 1 } });
  for (let i = 0; i < 100; i++) study.sample(i, [visible("frame")]);
  action = "exchange";
  study.sample(99, [visible("duplicate")]);
  study.sample(100, [visible("pad")]);
  study.mark("pad", "contact");
  study.sample(101, []);
  expect(study.rank()[0]!.objectId).toBe("frame");
  expect(study.rank(undefined, action)).toMatchObject([
    { objectId: "pad", samples: 2, frequency: .5, peakTick: 100, peakAction: action, contacts: 1 },
  ]);
  study.reset();
  expect(study.rank(undefined, action)).toEqual([]);
});

it("pins sockets across independently animated, reflected layers and rejects a collapsed ancestor", () => {
  const a = { x: 3, y: 7, rotation: .4, scaleX: -1.7, scaleY: .2 };
  const b = { x: 10, y: -2, rotation: .6, pivot: { x: 3, y: 9 }, scaleY: -1.2 };
  const pin = { x: -6, y: 5 }, arm = { x: 8, y: 9, rotation: .1 };
  const layer = { x: -11, y: 16, rotation: -.8, scaleX: 2, scaleY: -1 };
  const payload = { x: 1, y: 2, rotation: -.4, scaleX: -1 };
  for (let i = 0; i < 120; i++) {
    b.rotation += .12;
    arm.rotation -= .2;
    layer.rotation += .04;
    const target = anchorPoint2D(arm, pin, [a, b]);
    expect(pinAnchor2D(payload, pin, target, [layer, b])).toBe(true);
    const p = anchorPoint2D(payload, pin, [layer, b]);
    expect(Math.hypot(p.x - target.x, p.y - target.y)).toBeLessThan(1e-10);
  }
  const before = { ...payload };
  expect(pinAnchor2D(payload, pin, pin, [{ ...layer, scaleX: 0 }])).toBe(false);
  expect(payload).toEqual(before);
});
