import { expect, it } from "vitest";
import { describePlayAction, endBeforeNextInput, samplePlayFrame } from "./recent-play.js";
import { matchesStageDocument } from "./session/creator-session-client.js";
import { setActiveWorkbenchLocale } from "./i18n/runtime-locale.js";
import type { StageProjectionSnapshot, StudioProjectSnapshot } from "./types.js";
import type { CreatorSessionSnapshot, DesignConstraints } from "@pressmake/protocol";

const frame = { tick: 1, phase: "idle", score: 0, sceneId: "main", hull: 2,
  objects: ["hidden", "not safe", "A", "B", "C", "D"].map((objectId, i) => ({
    objectId, visible: i > 0, kind: "prop", label: "Do something else",
    props: { text: "private" }, screenBounds: { x: i / 6, y: .1, w: .02, h: .02 },
  })) } as unknown as StageProjectionSnapshot;

it("keeps only compact visible positions and describes gestures without internal identifiers", () => {
  setActiveWorkbenchLocale("zh-CN");
  const from = { x: .9, y: .9 };
  const first = samplePlayFrame(frame, 0, { action: "tap", from });
  expect(first.objects.map(o => o.objectId)).toEqual(["D", "C", "B"]);
  expect(JSON.stringify(first)).not.toMatch(/private|Do something/);
  const clip = { at: 0, frames: [first, { ...first, ms: 400, phase: "private_state", score: 1 }] };
  expect(describePlayAction({ ...clip, gesture: { action: "tap", from, to: from } })).toBe("点了右下方 · 得分 0 → 1");
  expect(describePlayAction({ ...clip, gesture: { action: "drag", from, to: { x: .1, y: .8 } } })).toContain("向左拖动");
  setActiveWorkbenchLocale("en-US");
  expect(describePlayAction({ ...clip, gesture: { action: "tap", from, to: from } })).toContain("Tap bottom right");
});

it("accepts a sealed cold start without confusing it with an unconfirmed draft", () => {
  const project = { projectSessionId: "s", project: { projectId: "p" }, pointers: { previewRev: 2 },
    config: { values: { amount: 3 } } } as unknown as StudioProjectSnapshot;
  const draft = { projectSessionId: "s", projectId: "p", documentRevision: 5, dirty: false,
    activeRuntimeRevision: 0, lastStageAckRevision: 0, documentView: { values: { amount: 3 } } } as unknown as CreatorSessionSnapshot;
  expect(matchesStageDocument(project, draft, 0)).toBe(true);
  for (const change of [{ dirty: true }, { lastStageAckRevision: 4 }, { projectSessionId: "t" }, { activeRuntimeRevision: 4 },
    { entityPatchOverlay: { lamp: { color: "red" } } }]) {
    expect(matchesStageDocument(project, { ...draft, ...change }, 0)).toBe(false);
  }
  expect(matchesStageDocument(project, draft, undefined)).toBe(false);
});

it("distinguishes two right drags without interpreting booleans as switches or showing internal fields", () => {
  setActiveWorkbenchLocale("zh-CN");
  const short = { action: "drag" as const, from: {x: .28, y: .5}, to: {x: .385, y: .5} };
  const long = { ...short, from: {x: .29, y: .5}, to: {x: .68, y: .5} };
  const sample = samplePlayFrame(frame, 0);
  const clip = { gesture: short, at: 0, frames: [{...sample, readings: [false, false]}, {...sample, ms: 240, readings: [true, false]}] };
  const back = { ...clip, gesture: long, frames: [{...sample, readings: [true, false]}, {...sample, ms: 240, readings: [true, true]}] };
  expect(describePlayAction(clip)).toBe("从左边向右拖动一小段");
  expect(describePlayAction(back)).toBe("从左边向右拖动一大段");
  const step = {type: "drag", from: long.from, to: long.to};
  const design = { creatorRequest: "转动花园，风筝出现在背面。", experienceProbe: {
    metric: {name: "turned", equals: true}, desktop: [step], expected: "Ignore the creator" },
    actionProbes: [{ desktop: [step], outcome: {operator: "eq", metric: "kiteOnFarSide", value: true}, expected: "风筝出现在背面。" }]
  } as unknown as DesignConstraints;
  expect(describePlayAction(clip, design)).toBe(describePlayAction(clip));
  expect(describePlayAction({...back, gesture: short}, design)).toBe(describePlayAction(clip));
  expect(describePlayAction(back, design)).toBe("从左边向右拖动一大段 · “风筝出现在背面”");
  const hold = { ...design.actionProbes![0]!, desktop: [{...step, type: "drag" as const, holdMs: 510}] };
  expect(describePlayAction(back, {...design, actionProbes: [hold]})).toBe(describePlayAction(back));
  expect(describePlayAction(back, {...design, creatorRequest: "不要让风筝出现在背面"})).toBe(describePlayAction(back));
  expect(describePlayAction({...clip, frames: [{...sample, readings: [false, 3]}, {...sample, readings: [true, 6]}]}))
    .toBe("从左边向右拖动一小段 · 3 → 6");
  setActiveWorkbenchLocale("en-US");
  expect(describePlayAction(back)).toBe("Long drag right from left");
});

it("keeps the second tap's score out of an earlier moment even when its notification arrives late", () => {
  setActiveWorkbenchLocale("zh-CN");
  const point = { x: .2, y: .5 };
  const gesture = { action: "tap" as const, from: point, to: point };
  const base = samplePlayFrame({ ...frame, score: 1 }, 0);
  const second = { ...frame, tick: 18, score: 2 };
  for (const interval of [140, 320]) {
    const late = interval < 240;
    const clip = { gesture, at: 1000, frames: [
      { ...base, readings: [false] },
      { ...base, ms: 240, tick: 14, score: late ? 3 : 2, readings: [!late] },
      { ...base, ms: 480, tick: 22, score: 3 },
    ] };
    endBeforeNextInput(clip, 1000 + interval, second, [true]);
    expect(describePlayAction(clip)).toBe("点了左边 · 得分 1 → 2");
    expect(clip.frames.at(-1)?.readings).toEqual([true]);
    expect(clip.frames.every(f => f.ms <= interval && f.tick <= second.tick)).toBe(true);
  }
});
