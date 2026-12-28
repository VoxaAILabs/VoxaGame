import { expect, it } from "vitest";
import type { AiSettings, LiveStageProgressSnapshot, PlaytestEvidence, RevisionRecord } from "@pressmake/protocol";
import type { StudioProjectSnapshot } from "../types.js";
import { ExperienceProbeSchema } from "@pressmake/protocol";
import { setActiveWorkbenchLocale } from "../i18n/runtime-locale.js";
import { localRepairDifference, buildLocalRetest, gameplayCandidate, gameplayFeedback, gameplayReview, repairUsage } from "./gameplay-feedback.js";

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

it("translates the built-in driving instruction without changing its evidence", () => {
  const quote = "沿弯转向并漂移蓄满后，在出弯提示亮起时松手才能强喷。";
  const evidence = { evidenceId: revision.evidenceId, artifactDigestHex: revision.artifactDigestHex,
    gameplayRuleCheck: { evidenceId: revision.evidenceId, artifactDigestHex: revision.artifactDigestHex,
      sourceRev: revision.sourceRev, summary: { status: "pending", quote, detail: "pending" } } } as PlaytestEvidence;
  setActiveWorkbenchLocale("en-US");
  try {
    expect(gameplayReview(revision, evidence)?.text).toContain("super boost");
    expect(gameplayReview(revision, evidence)?.quote).toBe(quote);
  } finally {
    setActiveWorkbenchLocale("zh-CN");
  }
  expect(gameplayFeedback(revision, evidence)).toContain(quote);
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

it("explains only version-bound local comparisons, independently of the stored label language", () => {
  const steps = [{ type: "tap", at: { target: "first" }, holdMs: 300 }, { type: "tap", at: { target: "second" } }];
  const experienceProbe = ExperienceProbeSchema.parse({ action: "try", expected: "respond",
    metric: { name: "status", equals: 1 }, desktop: steps, mobile: steps });
  try {
    for (const [compare, quote, zh, en] of [
      ["repeat-first", "换一种操作的反馈", "重复第一次操作", "repeating the first action"],
      ["omit-last", "Effect of the last input", "跳过最后一步", "skipping the last step"],
      ["quick", "松手时机的反馈", "提前松开", "releasing early"],
    ] as const) {
      const design = { experienceProbe, playDirection: { compare, aim: "a", chosen: "b", over: "c", keep: "d" } };
      const repair = { ...candidate, localRetest: true as const, quote };
      const verified: LiveStageProgressSnapshot = { ...progress, gameplayRepair: repair,
        verificationTrack: "full_gate", verificationLevel: "gameplay_verified" };
      const text = (p: LiveStageProgressSnapshot) => localRepairDifference(p.gameplayRepair, design, revision, p);
      setActiveWorkbenchLocale("zh-CN");
      expect(text(verified)).toContain(zh);
      setActiveWorkbenchLocale("en-US");
      expect(text(verified)).toContain(en);
      expect(text({ ...verified, gameplayRepair: { ...candidate, quote } })).toBeUndefined();
      expect(text({ ...verified, gameplayRepair: { ...repair, quote: "unrelated rule" } })).toBeUndefined();
      expect(text({ ...verified, evidenceId: "old" })).toBeUndefined();
      expect(localRepairDifference(repair, { playDirection: design.playDirection }, revision, verified)).toBeUndefined();
    }
  } finally {
    setActiveWorkbenchLocale(null);
  }
});
