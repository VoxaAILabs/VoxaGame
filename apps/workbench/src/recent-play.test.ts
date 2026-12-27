import { expect, it } from "vitest";
import { describePlayAction, samplePlayFrame } from "./recent-play.js";
import { matchesStageDocument } from "./session/creator-session-client.js";
import { setActiveWorkbenchLocale } from "./i18n/runtime-locale.js";
import type { StageProjectionSnapshot, StudioProjectSnapshot } from "./types.js";
import type { CreatorSessionSnapshot } from "@pressmake/protocol";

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
