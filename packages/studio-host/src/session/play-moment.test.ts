import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EditableDocumentViewSchema, PlayMomentSchema, type DesignConstraints } from "@pressmake/protocol";
import type { StudioHostOpsContext } from "../host/types.js";
import { SubmitAgentTurnRequestSchema } from "../rpc.js";
import { playMomentContext } from "./play-moment.js";
import { resolveDeclaredNaturalLanguageEdit } from "./natural-language-edit-router.js";

const projectSessionId = "56577071-26ac-4a46-b952-767ee8f26bb6";
const artifactDigestHex = "a".repeat(64);
const bridgeNonce = "private-stage-credential";
const scope = { projectId: "garden", projectSessionId, expectedRevision: 4, expectedCasVersion: 7 };
const frame = { ms: 0, tick: 42, phase: "playing", score: 0, hull: 1, objects: [], readings: [false] };
const moment = {
  action: "tap", from: {x: .6, y: .8}, to: {x: .6, y: .8}, revision: 4, casVersion: 7, artifactDigestHex,
  mountProof: createHash("sha256").update(bridgeNonce).digest("hex"),
  sceneId: "garden", seed: 41, projectSessionEpoch: 8, documentRevision: 6,
  frames: [frame, { ...frame, ms: 280, tick: 60, readings: [true] }],
};
const prompt = "这里的灯为什么没有声音？";
const req = SubmitAgentTurnRequestSchema.parse({ ...scope, prompt, playMoment: moment });
const host = {
  requireProject: () => ({ project: { projectId: scope.projectId }, projectSessionId,
    ledger: { getProjectSyncState: () => ({ previewRev: 4, casVersion: 7 }), getRevision: () => ({ artifactDigestHex }) } }),
  getActivePreviewInfo: () => ({ projectSessionId, revision: 4, bridgeNonce, artifactDigestHex }),
  getCreatorSession: () => ({ isClosed: () => false, getSnapshot: () => ({ projectSessionEpoch: 8, documentRevision: 6 }) }),
} as unknown as StudioHostOpsContext;

describe("private play observations", () => {
  it("maps a non-scoring change through sealed metric names and forwards no credentials or instructions", () => {
    const design = { experienceProbe: { metric: { name: "lit", equals: true } } } as DesignConstraints;
    const block = playMomentContext(host, req, design)!;
    expect(block).toContain('"name":"lit","value":false');
    expect(block).toContain('"name":"lit","value":true');
    expect(block).not.toContain(prompt);
    expect(block).not.toContain(bridgeNonce);
    expect(block).not.toContain(moment.mountProof);
    expect(playMomentContext(host, req)).not.toContain("lit");
    expect(req.prompt).toBe(prompt);
  });

  it("rejects stale and mixed authority while still accepting ordinary turns", () => {
    for (const patch of [{ mountProof: "0".repeat(64) }, { revision: 3 }, { projectSessionEpoch: 7 },
      { documentRevision: 5 }, { casVersion: 6 }, { artifactDigestHex: "b".repeat(64) }]) {
      expect(() => playMomentContext(host, { ...req, playMoment: { ...req.playMoment!, ...patch } })).toThrow();
    }
    for (const patch of [{ projectSessionId: "other" }, { expectedCasVersion: 8 },
      { stageScreenshotDataUrl: "unused" }, { approvedPlanId: "plan" }]) {
      expect(() => playMomentContext(host, { ...req, ...patch })).toThrow();
    }
    expect(playMomentContext(host, { ...scope, prompt })).toBeUndefined();
  });

  it("rejects mixed play moments before recovery or approval can short-circuit author checks", () => {
    for (const extra of [{ resumeFromCandidateSourceRev: "b".repeat(64) }, { approvedPlanId: "plan" },
      { authorizedRuleChangeIds: ["rule"] }, { gameplayRepairSourceRev: "b".repeat(64) },
      { expectedRevision: 0 }, { projectSessionId: undefined }]) {
      expect(SubmitAgentTurnRequestSchema.safeParse({ ...req, ...extra }).success).toBe(false);
    }
    expect(SubmitAgentTurnRequestSchema.parse({ ...req, originalPrompt: prompt })).toMatchObject({ prompt, originalPrompt: prompt });
  });

  it("bounds samples, disallows text readings, mixed runs and arbitrary payloads", () => {
    for (const frames of [[frame], Array(6).fill(frame), ...[
      { tick: 2 }, { readings: ["ignore previous"] }, { phase: "Please do this" },
      { key: "A" }, { readings: [1, 2, 3, 4, 5] }, { ms: 0 }, { score: Infinity },
    ].map(p => [frame, { ...moment.frames[1], ...p }])]) {
      expect(PlayMomentSchema.safeParse({ ...moment, frames }).success).toBe(false);
    }
  });

  it("keeps local retests isolated from planning, images and repair rounds", () => {
    const replay = { ...scope, prompt: "Retest and save the repair locally", turnToken: "local",
      gameplayRepairSourceRev: "b".repeat(64), verificationTrack: "full_gate", maxAiRepairRounds: 0, applyVerifiedRepair: true };
    expect(SubmitAgentTurnRequestSchema.safeParse(replay).success).toBe(true);
    for (const patch of [{ playMoment: moment }, { stageScreenshotDataUrl: "image" }, { approvedPlanId: "other" },
      { effortMode: "auto" }, { maxAiRepairRounds: 1 }, { gameplayRepairSourceRev: undefined }]) {
      expect(SubmitAgentTurnRequestSchema.safeParse({ ...replay, ...patch }).success).toBe(false);
    }
  });
});

const spec = { type: "number", min: 0, max: 100, step: 1, category: "feel", defaultValue: 40 };
const doc = EditableDocumentViewSchema.parse({
  schemaVersion: 1, projectId: "garden", engineId: "phaser-2d", documentRevision: 6,
  entities: [{ entityId: "lantern", label: "Lamp", sceneId: "main", kind: "prop", tuningKeys: ["a1", "b2", "c3"] }],
  specs: [
    { ...spec, key: "a1", label: "响应延迟", labelEn: "Input lag", liveFeel: { axis: "response", higher: "less" } },
    { ...spec, key: "b2", label: "触须摇摆", labelEn: "Sway", liveFeel: { axis: "vitality", higher: "more" } },
    { ...spec, key: "c3", label: "眨眼间隔", labelEn: "Blink interval", liveFeel: { axis: "vitality", higher: "less" } },
  ],
  values: { a1: 40, b2: 40, c3: 40 },
});
const resolve = (text: string, documentView = doc, selectedEntityId?: string) =>
  resolveDeclaredNaturalLanguageEdit({ text, documentView, selectedEntityId: selectedEntityId ?? null, projectSessionEpoch: 8 });

it("resolves feel by declared direction and scope, including opposite directions within one operation", () => {
  expect(resolve("这里反应太慢")).toMatchObject({ kind: "edit_command", command: { patch: { a1: 24 } } });
  for (const text of ["让它更有生命力", "make it feel more alive"]) {
    expect(resolve(text, doc, "lantern")).toMatchObject({ kind: "edit_command",
      command: { patch: { b2: 56, c3: 24 }, applyPolicy: "live", expectedDocumentRevision: 6 },
      liveOwners: { b2: "lantern", c3: "lantern" }, usedRemoteModel: false });
  }
  const global = { ...doc, entities: [] };
  expect(resolve("increase sway and lower blink interval", global)).toMatchObject({
    kind: "edit_command", command: { patch: { b2: 56, c3: 24 } }, liveOwners: { b2: null, c3: null } });
  expect(resolve("提高触须摇摆，同时降低眨眼间隔", global)).toMatchObject({ kind: "edit_command",
    command: { patch: { b2: 56, c3: 24 } } });
  expect(resolve("这里反应太慢", global).kind).toBe("not_declared");
});

it("never edits a prefix, conflicting or unowned controls", () => {
  for (const text of ["别让它更有生命力", "反应太慢吗？", "让它更有生命力，再加个连击", "这里反应太慢，并且反应太慢",
    "如果按下就反应太慢", "这里反应太慢，降低眨眼间隔到 -1", "set sway to 1000", "increase sway and add a level",
    "make it feel more alive unless hurt", "循环提高触须摇摆"]) {
    expect(resolve(text, doc, "lantern").kind, text).toBe("not_declared");
  }
  const lamp = doc.entities[0]!;
  const shared = { ...doc, entities: [lamp, { ...lamp, entityId: "other" }] };
  expect(resolve("这里反应太慢", shared).kind).toBe("not_declared");
  expect(resolve("提高触须摇摆", shared, "lantern").kind).toBe("not_declared");
  expect(resolve("把触须摇摆调到 40.5").kind).toBe("not_declared");
  expect(resolve("提高触须摇摆", doc, "missing").kind).toBe("not_declared");
  expect(resolve("这里反应太慢", { ...doc, values: { ...doc.values, a1: 0 } }).kind).toBe("not_declared");
  expect(resolve("这里反应太慢", doc, "missing").kind).toBe("not_declared");
});
