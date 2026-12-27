import { expect, it } from "vitest";
import type { AiSettings, LiveStageProgressSnapshot, PlaytestEvidence, RevisionRecord } from "@pressmake/protocol";
import type { StudioProjectSnapshot } from "../types.js";
import { buildLocalRetest, gameplayCandidate, gameplayFeedback, repairUsage } from "./gameplay-feedback.js";

const revision = { projectId:"p", revision:2, evidenceId:"proof2", artifactDigestHex:"a".repeat(64),
  sourceRev:"b".repeat(64) } as RevisionRecord;
const candidate = { baselineRevision:2, sourceRev:"c".repeat(64), quote:"Only after the second jump" };
const progress = {jobId:"job", terminal:true, hasOwner:false, paused:false, bestRevision:2,
  evidenceId:"proof2", artifactDigestHex:revision.artifactDigestHex, casVersion:4,
  gameplayRepair:candidate} as LiveStageProgressSnapshot;
const snap = { project:{projectId:"p"}, pointers:{projectId:"p",previewRev:2,casVersion:4},
  revisions:[revision] } as StudioProjectSnapshot;

it("offers the private draft only for its exact current baseline", () => {
  expect(gameplayCandidate(snap,progress)).toBe(candidate);
  for (const patch of [{bestRevision:3},{terminal:false},{paused:true},{hasOwner:true},{casVersion:3},
    {evidenceId:"proof1"},{artifactDigestHex:"f".repeat(64)},{gameplayRepair:{...candidate,baselineRevision:1}}]) {
    expect(gameplayCandidate(snap,{...progress,...patch})).toBeUndefined();
  }
  expect(gameplayCandidate({...snap,project:{...snap.project,projectId:"other"}},progress)).toBeUndefined();
});

it("requires a source and artifact bound report, never infers a rule from a boot", () => {
  const evidence = { evidenceId:revision.evidenceId, artifactDigestHex:revision.artifactDigestHex,
    verificationLevel:"boot_smoke_only" } as PlaytestEvidence;
  expect(gameplayFeedback(revision,evidence)).toBeUndefined();
  const checked = { ...evidence, gameplayRuleCheck: { evidenceId:evidence.evidenceId,
    artifactDigestHex:evidence.artifactDigestHex, sourceRev:revision.sourceRev,
    summary:{ status:"pending" as const, quote:candidate.quote, detail:"pending" } } };
  expect(gameplayFeedback(revision, checked)).toContain(candidate.quote);
  expect(gameplayFeedback({...revision,sourceRev:candidate.sourceRev},checked)).toBeUndefined();
  expect(gameplayFeedback({...revision,artifactDigestHex:"changed"},checked)).toBeUndefined();
});

it("builds only an isolated, version-bound request after host opt-in", () => {
  const current = { ...snap, projectSessionId: "session" };
  const enabled = { ...progress, gameplayRepair: { ...candidate, localRetest: true as const } };
  expect(buildLocalRetest(current, progress, "turn")).toBeUndefined();
  expect(buildLocalRetest(current, { ...enabled, casVersion: 3 }, "turn")).toBeUndefined();
  expect(buildLocalRetest(current, enabled, "turn")).toEqual({
    projectId: "p", projectSessionId: "session", expectedRevision: 2, expectedCasVersion: 4,
    prompt: expect.stringMatching(/在本机重测并保存修复稿|Retest and save the repair locally/),
    turnToken: "turn", gameplayRepairSourceRev: candidate.sourceRev, applyVerifiedRepair: true,
    verificationTrack: "full_gate", maxAiRepairRounds: 0,
  });
});

it("describes the configured service before submitting a model request", () => {
  const service = (baseUrl: string) => ({activeEngine:"pi-byok",byok:{providerId:"custom",baseUrl}} as AiSettings);
  expect(repairUsage(service("http://127.0.0.1:8000/v1"))).toMatch(/本机|local/i);
  expect(repairUsage(service("https://model.example/v1"))).toMatch(/收费|charges/i);
});
