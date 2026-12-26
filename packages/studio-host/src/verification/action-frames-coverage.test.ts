import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import {
  ActionEvidenceSchema,
  MAX_VISUAL_REVIEW_BYTES,
  MAX_VISUAL_REVIEW_FRAMES,
  type PartStudy,
  type VisualReviewEvidenceManifest,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildTargetedRefinementPlan } from "../director/creation-job.js";
import { buildAssetReview } from "../host/turn-helpers/asset-review.js";
import { appendExperienceImages, type CheckedExperience } from "../host/turn-helpers/experience-review.js";
import {
  actionExposureSummary,
  matchedActionFrames,
  numberedActionFrames,
  observedSequence,
  rankObservedRunsForAction,
  restrictedResultSequence,
  type ActionDiagnostics,
  type CheckedAction,
} from "./action-frames.js";
import { assessCoverageRegression, briefRequirements, summarizeCandidateActionEvidence } from "./visual-coverage.js";
import {
  compareCandidatesBlindAB,
  evaluateBlindVisualCritic,
  VISUAL_CRITIC_DIMENSIONS,
  type BlindPairwiseComparisonPacket,
  type BlindVisualCriticPacket,
} from "./visual-critic.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makePng(seed: number, width = 40, height = 30): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    rgba[o] = (seed * 37 + i * 3) & 255;
    rgba[o + 1] = (seed * 53 + i * 5) & 255;
    rgba[o + 2] = (seed * 71 + i * 7) & 255;
    rgba[o + 3] = 255;
  }
  return encodePngRgba({ width, height, rgba });
}

function makeAllDimensionScores(score = 86) {
  return VISUAL_CRITIC_DIMENSIONS.map((dimension) => ({
    dimension,
    score,
    rationale: `Solid visual quality on ${dimension}.`,
  }));
}

async function createManifestFixture(opts?: {
  artifactDigestHex?: string;
  frameCount?: number;
  seedOffset?: number;
}) {
  const baseDir = await mkdtemp(path.join(await realpath(os.tmpdir()), "pm-dline-critic-"));
  tempDirs.push(baseDir);
  await mkdir(path.join(baseDir, "evidence"), { recursive: true });
  const artifactDigestHex = opts?.artifactDigestHex ?? "a".repeat(64);
  const count = opts?.frameCount ?? 3;
  const offset = opts?.seedOffset ?? 0;
  const kinds = ["clean_frame", "hud_frame", "burst_frame"] as const;
  const frames: VisualReviewEvidenceManifest["frames"] = [];
  for (let i = 0; i < count; i++) {
    const bytes = makePng(100 + offset * 20 + i);
    const relPath = `evidence/orig-${i}.png`;
    await writeFile(path.join(baseDir, relPath), bytes);
    const kind = kinds[i % 3]!;
    frames.push({
      id: `${i % 2 === 0 ? "desktop" : "mobile"}-${kind}-${i}`,
      kind,
      relPath,
      sha256Hex: sha256Hex(bytes),
      tick: 10 + i * 10,
      timestampMs: 100 + i * 100,
      cameraLabel: kind === "clean_frame" ? "gameplay-action" : `cam-${i}`,
    });
  }
  const manifest: VisualReviewEvidenceManifest = {
    schemaVersion: 2,
    artifactDigestHex,
    seed: 42,
    backend: "webgl2",
    viewport: { id: "desktop", width: 1280, height: 720, dpr: 2 },
    exposure: 1,
    qualityTier: "high-desktop",
    inputTraceDigest: sha256Hex("trace-42"),
    frames,
    createdAt: "2026-12-14T00:00:00.000Z",
  };
  return { baseDir, manifest };
}

function makeStudy(parts: Array<{
  key: string;
  bounds: [number, number, number, number];
  clipped?: boolean;
  meeting?: boolean;
}>): PartStudy {
  return {
    version: 1,
    method: "depth-grid",
    partial: false,
    parts: parts.map((p, i) => ({
      key: p.key,
      bounds: p.bounds,
      share: 0.05,
      distance: 1.2 + i * 0.1,
      visibleTriangles: 16,
      dominantFace: 0.4,
      edgeShare: 0.25,
      cues: [
        ...(p.meeting !== false ? ["camera-linked" as const, "depth-switch" as const] : ["camera-linked" as const]),
        ...(p.clipped ? ["edge-clipped" as const] : []),
      ],
      priority: 0.7,
    })),
  };
}

function makeSelection(overrides: Partial<NonNullable<ActionDiagnostics["selection"]>> = {}) {
  return {
    candidateCount: 5,
    anchorMs: 400,
    selectedAtMs: 400,
    anchorDistanceMs: 0,
    selectedExposureScore: 0.5,
    anchorExposureScore: 0.5,
    risingParts: 0,
    unclippedRisingParts: 0,
    clippedRisingParts: 0,
    promotedForExposure: false,
    ...overrides,
  };
}

function makeObservedDiagnostics(overrides: Partial<ActionDiagnostics> = {}): ActionDiagnostics {
  return {
    outcome: "confirmed",
    transition: "distinct",
    result: "distinct",
    contactVisibility: "unverified",
    failureCode: "none",
    ...overrides,
  };
}

function makeActionRun(opts: {
  id?: string;
  action: string;
  viewportId?: string;
  mode?: "motion" | "discrete";
  basis?: "declared" | "mapped" | "regression";
  status?: "observed" | "insufficient" | "unavailable";
  idleCompared?: boolean;
  planKey?: string;
  seed: number;
  peakAtMs?: number;
  afterAtMs?: number;
  uncertaintyMs?: number;
  beforeStudy?: PartStudy;
  peakStudy?: PartStudy;
  withCrop?: boolean;
  diagnostics?: ActionDiagnostics;
}): CheckedAction {
  const mode = opts.mode ?? "motion";
  const unc = opts.uncertaintyMs ?? 12;
  const beforeBytes = makePng(opts.seed);
  const peakBytes = makePng(opts.seed + 1);
  const afterBytes = makePng(opts.seed + 2);
  const cropBytes = makePng(opts.seed + 3, 20, 15);
  const frames: CheckedAction["frames"] = mode === "discrete"
    ? [
        { role: "before", atMs: -20, uncertaintyMs: unc, bytes: beforeBytes, changedFraction: 0 },
        {
          role: "after", atMs: opts.afterAtMs ?? 320, uncertaintyMs: unc, bytes: afterBytes, changedFraction: 0.4,
          ...(opts.withCrop ? { crop: { bytes: cropBytes, x: 0, y: 0, width: 20, height: 15 } } : {}),
        },
      ]
    : [
        {
          role: "before", atMs: -20, uncertaintyMs: unc, bytes: beforeBytes, changedFraction: 0,
          ...(opts.beforeStudy ? { partStudy: opts.beforeStudy } : {}),
        },
        {
          role: "peak", atMs: opts.peakAtMs ?? 360, uncertaintyMs: unc, bytes: peakBytes, changedFraction: 0.7,
          ...(opts.peakStudy ? { partStudy: opts.peakStudy } : {}),
          ...(opts.withCrop ? { crop: { bytes: cropBytes, x: 4, y: 4, width: 20, height: 15 } } : {}),
        },
        { role: "after", atMs: opts.afterAtMs ?? 900, uncertaintyMs: unc, bytes: afterBytes, changedFraction: 0.5 },
      ];
  return {
    id: opts.id ?? `${opts.action}-${opts.viewportId ?? "desktop"}-${opts.seed}`,
    action: opts.action,
    viewportId: opts.viewportId ?? "desktop",
    width: 40,
    height: 30,
    mode,
    basis: opts.basis ?? "declared",
    status: opts.status ?? "observed",
    ...(opts.idleCompared !== undefined ? { idleCompared: opts.idleCompared } : {}),
    planDigestHex: sha256Hex(opts.planKey ?? `${opts.action}:${opts.viewportId ?? "desktop"}`),
    ...(opts.diagnostics ? { diagnostics: opts.diagnostics } : {}),
    frames,
  };
}

function makeChecked(actions: CheckedAction[], opts?: { artifactDigestHex?: string; sourceRev?: string }) {
  return {
    artifactDigestHex: opts?.artifactDigestHex ?? "a".repeat(64),
    ...(opts?.sourceRev ? { sourceRev: opts.sourceRev } : {}),
    actions,
    frames: [],
    views: [],
    issues: [],
  } as unknown as CheckedExperience;
}

const passingVerdictBase = {
  overallScore: 88,
  minCriticalScore: 85,
  dimensionScores: makeAllDimensionScores(86),
  defects: [],
  unmetUserRequirements: [],
  confidence: 0.92,
  decision: "visual_passed",
};

describe("Host action frame selection, diagnostics explanations and contact coverage", () => {
  const sourceRev = "f".repeat(64);

  it("prefers in-frame contact view over edge-clipped desktop across critic, asset review and refinement handoff", async () => {
    const { baseDir, manifest } = await createManifestFixture({ frameCount: 8 });
    const prompt = "机械臂。夹爪合拢抓取连杆。工作台有金属质感";
    const clippedStudy = makeStudy([
      { key: "p11111111", bounds: [0.3, 0.7, 0.6, 1], clipped: true },
      { key: "p22222222", bounds: [0.5, 0.72, 0.75, 1], clipped: true },
    ]);
    const inFrameStudy = makeStudy([
      { key: "p11111111", bounds: [0.25, 0.45, 0.55, 0.78] },
      { key: "p22222222", bounds: [0.48, 0.48, 0.76, 0.82] },
    ]);
    const desktopClipped = makeActionRun({
      id: "clamp-desktop", action: "夹爪合拢抓取连杆", viewportId: "desktop", seed: 10, withCrop: true,
      peakStudy: clippedStudy, idleCompared: true,
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 4, unclippedRisingParts: 1, clippedRisingParts: 3, selectedExposureScore: 0.35 }),
      }),
    });
    const mobileInFrame = makeActionRun({
      id: "clamp-mobile", action: "夹爪合拢抓取连杆", viewportId: "mobile", seed: 20, withCrop: true,
      peakStudy: inFrameStudy, idleCompared: true,
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 4, unclippedRisingParts: 4, clippedRisingParts: 0, selectedExposureScore: 0.88, promotedForExposure: true }),
      }),
    });
    // Pack 5 other actions so total distinct actions fill 8 + 6*3 = 24 slots (matching G's multi-action budget).
    const fillerActions = ["动作一", "动作二", "动作三", "动作四", "动作五"].map((name, i) =>
      makeActionRun({
        id: `filler-${i}`, action: name, viewportId: "desktop", seed: 40 + i * 5, idleCompared: true,
        diagnostics: makeObservedDiagnostics({
          selection: makeSelection({ risingParts: 2, unclippedRisingParts: 2, clippedRisingParts: 0, selectedExposureScore: 0.6 }),
        }),
      }),
    );
    const fullPrompt = `${prompt}。${fillerActions.map(a => a.action).join("。")}`;
    const experience = makeChecked(
      [fillerActions[0]!, fillerActions[1]!, fillerActions[2]!, desktopClipped, mobileInFrame, fillerActions[3]!, fillerActions[4]!],
      { sourceRev },
    );
    const origSlots = manifest.frames.map(() => ({ byteLength: 500 }));
    const numbered = numberedActionFrames(origSlots, experience);
    expect(numbered).toHaveLength(16); // 8 originals + 16 = 24 cap (5*3 + 0 wait: 5 actions = 15, 6th needs 3 > 1 -> 5 actions + 1 crop)
    // Specifically verify clamp selected mobile (in-frame) FIRST at Frames 18..20 instead of desktop (clipped)!
    const clampSamples = numbered.filter(s => s.sample.actionId === "clamp-mobile" || s.sample.actionId === "clamp-desktop");
    expect(clampSamples.slice(0, 3).map(s => s.sample.actionId)).toEqual(["clamp-mobile", "clamp-mobile", "clamp-mobile"]);
    expect(clampSamples.slice(0, 3).map(s => s.slotLabel)).toEqual(["Frame 18", "Frame 19", "Frame 20"]);

    // Verify critic, buildAssetReview, and appendExperienceImages see the EXACT SAME Frame N slots!
    let sentPacket: BlindVisualCriticPacket | undefined;
    await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: fullPrompt,
      intent: { sourceRev }, experience,
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames(packet) {
          sentPacket = packet;
          return {
            ...passingVerdictBase,
            observations: briefRequirements(fullPrompt).map(({ id, text }) => ({
              sourceId: id, quote: text, kind: text === "夹爪合拢抓取连杆" ? "action" : "subject",
              status: "seen",
              frames: text === "夹爪合拢抓取连杆" ? ["Frame 18", "Frame 19", "Frame 20"] : ["Frame 1"],
              observation: "Visible in rendered frame",
            })),
          };
        },
      },
    });
    expect(sentPacket?.frames.length).toBeLessThanOrEqual(MAX_VISUAL_REVIEW_FRAMES);
    expect(sentPacket?.frames[18]?.bytes.equals(mobileInFrame.frames[1]!.bytes)).toBe(true); // Frame 19 = mobile peak
    expect(sentPacket?.userPrompt).toContain('"framingHint":"in_frame"');
    expect(sentPacket?.userPrompt).toContain('"promotedForExposure":true');
    expect(sentPacket?.userPrompt).toContain('"contactVisibility":"unverified"');

    const handoffFrames = sentPacket!.frames.slice(0, manifest.frames.length);
    const authorImages = handoffFrames.map((f, i) => ({
      id: `orig-${i}`, name: f.slotLabel, mediaType: "image/png" as const,
      dataUrl: "data:image/png;base64," + f.base64,
    }));
    const appended = appendExperienceImages(experience, authorImages, handoffFrames, ["clamp-mobile"]);
    const authorPeak = appended.attached.find(a => a.actionId === "clamp-mobile" && a.role === "peak" && !a.crop);
    expect(authorPeak?.name).toBe("Frame 19");

    const assetReview = await buildAssetReview({
      sourceRev, artifactDigestHex: manifest.artifactDigestHex, manifest,
      evidence: { artifactDigestHex: manifest.artifactDigestHex } as never,
      experience, frames: handoffFrames, userAttachments: authorImages, targets: [],
    });
    const clampRow = assetReview.handoff.focus.find(f => f.exposure?.action === "clamp-mobile");
    expect(clampRow?.detail?.original).toBe("Frame 19");
  });

  it("pairs wrong/clipped phase with visible contact phase and lets critic judge transition and contact independently", async () => {
    const { baseDir, manifest } = await createManifestFixture({ frameCount: 3 });
    const prompt = "合拢夹爪抓取圆杆";
    const reqId = briefRequirements(prompt)[0]!.id;
    const wrongPhase = makeActionRun({
      id: "clamp-late", action: "合拢夹爪", viewportId: "desktop", seed: 10,
      planKey: "clamp-phase-late", peakAtMs: 820, afterAtMs: 1400, idleCompared: true,
      peakStudy: makeStudy([
        { key: "paaaaaaaa", bounds: [0.4, 0.78, 0.7, 1], clipped: true },
        { key: "pbbbbbbbb", bounds: [0.55, 0.8, 0.82, 1], clipped: true },
      ]),
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ anchorMs: 800, selectedAtMs: 820, risingParts: 2, unclippedRisingParts: 0, clippedRisingParts: 2, selectedExposureScore: 0.2 }),
      }),
    });
    const contactPhase = makeActionRun({
      id: "clamp-contact", action: "合拢夹爪", viewportId: "desktop", seed: 30,
      planKey: "clamp-phase-contact", peakAtMs: 320, afterAtMs: 1400, idleCompared: true,
      peakStudy: makeStudy([
        { key: "paaaaaaaa", bounds: [0.2, 0.3, 0.52, 0.68] },
        { key: "pbbbbbbbb", bounds: [0.48, 0.34, 0.78, 0.72] },
      ]),
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ anchorMs: 320, selectedAtMs: 320, risingParts: 2, unclippedRisingParts: 2, clippedRisingParts: 0, selectedExposureScore: 0.9, promotedForExposure: true }),
      }),
    });
    // Both phases fit in 24 frames: Frames 4..6 = contactPhase (picked first!), Frames 7..9 = wrongPhase (paired!).
    const experience = makeChecked([wrongPhase, contactPhase], { sourceRev });
    const numbered = numberedActionFrames(manifest.frames.map(() => ({ byteLength: 500 })), experience);
    expect(numbered.map(s => `${s.slotLabel}:${s.sample.actionId}:${s.sample.role}`)).toEqual([
      "Frame 4:clamp-contact:before", "Frame 5:clamp-contact:peak", "Frame 6:clamp-contact:after",
      "Frame 7:clamp-late:before", "Frame 8:clamp-late:peak", "Frame 9:clamp-late:after",
    ]);

    const runReview = (observations: unknown[]) => evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev }, experience,
      adapter: { modelId: "blind", async evaluateBlindFrames() { return { ...passingVerdictBase, observations }; } },
    });

    // Pattern 1: Critic cites contactPhase (Frames 4,5,6) for action AND Frame 5 for both sides + contact -> PASSES!
    const direct = await runReview([
      { sourceId: reqId, quote: "合拢夹爪", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5", "Frame 6"], observation: "Jaws close around rod cleanly" },
      { sourceId: reqId, quote: "夹爪", kind: "subject", during: "合拢夹爪", aspect: "shape", status: "seen", frames: ["Frame 5"], region: [0.2, 0.3, 0.52, 0.68], observation: "Upper and lower jaws beveled cleanly" },
      { sourceId: reqId, quote: "圆杆", kind: "subject", during: "合拢夹爪", aspect: "shape", status: "seen", frames: ["Frame 5"], region: [0.48, 0.34, 0.78, 0.72], observation: "Cylindrical rod aligned along grip axis" },
      { sourceId: reqId, quote: "抓取", kind: "visual", during: "合拢夹爪", aspect: "contact", status: "seen", frames: ["Frame 5"], region: [0.42, 0.38, 0.6, 0.62], observation: "Jaw pads meet the rod surface without clipping" },
    ]);
    expect(direct.gatePassed).toBe(true);

    // Pattern 2: Critic cites wrongPhase (Frames 7,8,9) for transition AND paired contactPhase (Frame 5) for shape & contact -> PASSES!
    const paired = await runReview([
      { sourceId: reqId, quote: "合拢夹爪", kind: "action", status: "seen", frames: ["Frame 7", "Frame 8", "Frame 9"], observation: "Full clamp transition completes" },
      { sourceId: reqId, quote: "夹爪", kind: "subject", during: "合拢夹爪", aspect: "shape", status: "seen", frames: ["Frame 5"], region: [0.2, 0.3, 0.52, 0.68], observation: "Articulated jaws visible in frame" },
      { sourceId: reqId, quote: "圆杆", kind: "subject", during: "合拢夹爪", aspect: "shape", status: "seen", frames: ["Frame 5"], region: [0.48, 0.34, 0.78, 0.72], observation: "Rod shaft cleanly rendered" },
      { sourceId: reqId, quote: "抓取", kind: "visual", during: "合拢夹爪", aspect: "contact", status: "seen", frames: ["Frame 5"], region: [0.42, 0.38, 0.6, 0.62], observation: "Contact pads wrap the rod at peak" },
    ]);
    expect(paired.gatePassed).toBe(true);

    // Pattern 3: Critic rubber-stamps contact on the clipped wrongPhase (Frame 8) while ignoring the available in_frame phase -> REJECTED!
    const rubberStamped = await runReview([
      { sourceId: reqId, quote: "合拢夹爪", kind: "action", status: "seen", frames: ["Frame 7", "Frame 8", "Frame 9"], observation: "Full clamp transition completes" },
      { sourceId: reqId, quote: "夹爪", kind: "subject", during: "合拢夹爪", aspect: "shape", status: "seen", frames: ["Frame 8"], region: [0.4, 0.78, 0.7, 0.95], observation: "Partial jaw edge" },
      { sourceId: reqId, quote: "圆杆", kind: "subject", during: "合拢夹爪", aspect: "shape", status: "seen", frames: ["Frame 8"], region: [0.55, 0.8, 0.82, 0.95], observation: "Partial rod edge" },
      { sourceId: reqId, quote: "抓取", kind: "visual", during: "合拢夹爪", aspect: "contact", status: "seen", frames: ["Frame 8"], region: [0.5, 0.8, 0.7, 0.95], observation: "Claimed contact on clipped frame" },
    ]);
    expect(rubberStamped.gatePassed).toBe(false);
    const contactItem = rubberStamped.verdict.coverage?.items.find(i => i.aspect === "contact");
    expect(contactItem?.status).toBe("unobserved");
    expect(contactItem?.observation).toMatch(/clearer in-frame contact/i);
  });

  it("reports off-screen / edge-clipped contact to the refinement author while preserving observed action outcome/transition", async () => {
    const { baseDir, manifest } = await createManifestFixture({ frameCount: 3 });
    const prompt = "转动转盘并扣合门栓";
    const reqId = briefRequirements(prompt)[0]!.id;
    // Edge-clipped moving parts with no depth-switch mate (other part off-screen!).
    const clippedRun = makeActionRun({
      id: "latch-desktop", action: "扣合门栓", viewportId: "desktop", seed: 10, idleCompared: true,
      peakStudy: makeStudy([{ key: "p33333333", bounds: [0.4, 0.85, 0.65, 1], clipped: true, meeting: false }]),
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 2, unclippedRisingParts: 0, clippedRisingParts: 2, selectedExposureScore: 0.15 }),
      }),
    });
    const experience = makeChecked([clippedRun], { sourceRev });

    // Critic inspects action and subject shape but omits contact -> host keeps action seen AND opens contact gap!
    const omittedContact = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev }, experience,
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames() {
          return {
            ...passingVerdictBase,
            observations: [
              { sourceId: reqId, quote: "转动转盘并", kind: "context", status: "irrelevant", frames: [], observation: "Secondary lead-in" },
              { sourceId: reqId, quote: "扣合门栓", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5", "Frame 6"], observation: "Latch transitions from open to closed" },
              { sourceId: reqId, quote: "门栓", kind: "subject", during: "扣合门栓", aspect: "shape", status: "seen", frames: ["Frame 5"], region: [0.4, 0.8, 0.65, 0.96], observation: "Upper edge of latch visible" },
            ],
          };
        },
      },
    });
    expect(omittedContact.gatePassed).toBe(false);
    const items = omittedContact.verdict.coverage!.items;
    expect(items.find(i => i.kind === "action")?.status).toBe("seen");
    const synthesizedContact = items.find(i => i.during === "扣合门栓" && i.aspect === "contact");
    expect(synthesizedContact?.status).toBe("unobserved");
    expect(synthesizedContact?.observation).toMatch(/edge-clipped.*contact visibility/i);
    const directives = buildTargetedRefinementPlan({ verdict: omittedContact.verdict, roundIndex: 1 }).fixPromptDirectives;
    expect(directives.join(" ")).toMatch(/Inspect contact at the peak of 扣合门栓.*edge-clipped/i);

    // Reopening the sealed verdict must validate cleanly with 0 model calls!
    const reopened = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev }, experience, savedVerdict: omittedContact.verdict,
      adapter: { modelId: "blind", async evaluateBlindFrames() { throw new Error("unexpected read"); } },
    });
    expect(reopened.reusedVerdict).toBe(true);
    expect(reopened.gatePassed).toBe(false);
  });

  it("does not block actions with no contact requirement and lets actual originals verify unknown telemetry (2D/custom)", async () => {
    const { baseDir, manifest } = await createManifestFixture({ frameCount: 3 });

    // Case 1: Pure movement action with edge-entering environment parts (NO contact requirement, NO during target) -> PASSES!
    const movePrompt = "沿走廊前进";
    const moveReqId = briefRequirements(movePrompt)[0]!.id;
    const moveRun = makeActionRun({
      id: "walk", action: "沿走廊前进", viewportId: "desktop", seed: 10, idleCompared: true,
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 2, unclippedRisingParts: 0, clippedRisingParts: 2 }),
      }),
    });
    const moveRes = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: movePrompt,
      intent: { sourceRev }, experience: makeChecked([moveRun], { sourceRev }),
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames() {
          return {
            ...passingVerdictBase,
            observations: [{ sourceId: moveReqId, quote: "沿走廊前进", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5", "Frame 6"], observation: "Player advances smoothly down corridor" }],
          };
        },
      },
    });
    expect(moveRes.gatePassed).toBe(true);

    // Case 2: Discrete switch with contactVisibility "not_applicable" & transition "not_applicable" -> PASSES!
    const switchPrompt = "切换闸刀";
    const switchReqId = briefRequirements(switchPrompt)[0]!.id;
    const switchRun = makeActionRun({
      id: "toggle", action: "切换闸刀", viewportId: "desktop", mode: "discrete", seed: 20, idleCompared: true,
      diagnostics: {
        outcome: "confirmed", transition: "not_applicable", result: "distinct",
        contactVisibility: "not_applicable", failureCode: "none",
      },
    });
    // Discrete with indistinct result must still fail observedSequence!
    expect(observedSequence({ ...switchRun, diagnostics: { ...switchRun.diagnostics!, result: "indistinct" } })).toBeUndefined();

    // Case 2b: Reversible hold-and-release motion (returns to idle after release -> result "indistinct", transition "distinct") -> PASSES!
    const reversiblePrompt = "按住抬起潜望镜";
    const reversibleReqId = briefRequirements(reversiblePrompt)[0]!.id;
    const reversibleRun = makeActionRun({
      id: "periscope", action: "按住抬起潜望镜", viewportId: "desktop", mode: "motion", seed: 25, idleCompared: true,
      diagnostics: makeObservedDiagnostics({ result: "indistinct" }),
    });
    expect(observedSequence(reversibleRun)).toHaveLength(3);
    const reversibleRes = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: reversiblePrompt,
      intent: { sourceRev }, experience: makeChecked([reversibleRun], { sourceRev }),
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames(packet) {
          expect(packet.userPrompt).toContain('"transition":"distinct"');
          expect(packet.userPrompt).toContain('"result":"indistinct"');
          return {
            ...passingVerdictBase,
            observations: [{ sourceId: reversibleReqId, quote: "按住抬起潜望镜", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5", "Frame 6"], observation: "Periscope rises while held and retracts on release" }],
          };
        },
      },
    });
    expect(reversibleRes.gatePassed).toBe(true);
    const switchRes = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: switchPrompt,
      intent: { sourceRev }, experience: makeChecked([switchRun], { sourceRev }),
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames() {
          return {
            ...passingVerdictBase,
            observations: [{ sourceId: switchReqId, quote: "切换闸刀", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5"], observation: "Breaker flips from red to green" }],
          };
        },
      },
    });
    expect(switchRes.gatePassed).toBe(true);

    // Case 3: 2D/custom-shader scene with NO partStudy & contactVisibility "unverified" -> actual original pixels verify contact!
    const twoDPrompt = "折纸鹤展开翅膀时折痕贴合";
    const twoDReqId = briefRequirements(twoDPrompt)[0]!.id;
    const twoDRun = makeActionRun({
      id: "unfold-2d", action: "展开翅膀", viewportId: "desktop", seed: 30, idleCompared: true,
      diagnostics: makeObservedDiagnostics({ contactVisibility: "unverified" }),
    });
    expect(actionExposureSummary(twoDRun).framing).toBe("unknown");
    const twoDRes = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: twoDPrompt,
      intent: { sourceRev }, experience: makeChecked([twoDRun], { sourceRev }),
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames() {
          return {
            ...passingVerdictBase,
            observations: [
              { sourceId: twoDReqId, quote: "折纸鹤", kind: "subject", during: "展开翅膀", aspect: "shape", status: "seen", frames: ["Frame 5"], region: [0.15, 0.2, 0.85, 0.8], observation: "Origami crane silhouette clean at peak" },
              { sourceId: twoDReqId, quote: "展开翅膀", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5", "Frame 6"], observation: "Wings unfold symmetrically" },
              { sourceId: twoDReqId, quote: "时", kind: "context", status: "irrelevant", frames: [], observation: "Connective" },
              { sourceId: twoDReqId, quote: "折痕贴合", kind: "visual", during: "展开翅膀", aspect: "contact", status: "seen", frames: ["Frame 5"], region: [0.3, 0.3, 0.7, 0.7], observation: "Wing crease meets body fold cleanly in the 2D frame" },
            ],
          };
        },
      },
    });
    expect(twoDRes.gatePassed).toBe(true);
  });

  it("gates restricted before/after clues strictly and never lets them certify transition or contact", async () => {
    const { baseDir, manifest } = await createManifestFixture({ frameCount: 3 });
    const prompt = "轻触拉杆解锁闸门";
    const reqId = briefRequirements(prompt)[0]!.id;

    const validClueRun = makeActionRun({
      id: "lever-mobile", action: "轻触拉杆", viewportId: "mobile", seed: 10,
      status: "insufficient", basis: "declared", idleCompared: true,
      diagnostics: {
        outcome: "confirmed", transition: "indistinct", result: "distinct",
        contactVisibility: "unverified", failureCode: "indistinct_transition_vs_idle",
      },
    });
    expect(observedSequence(validClueRun)).toBeUndefined();
    const pair = restrictedResultSequence(validClueRun);
    expect(pair?.map(f => f.role)).toEqual(["before", "after"]);

    // Exhaustive negative gates on restrictedResultSequence!
    const rejectCases: CheckedAction[] = [
      { ...validClueRun, basis: "mapped" },
      { ...validClueRun, basis: "regression" },
      { ...validClueRun, status: "unavailable" },
      { ...validClueRun, idleCompared: false },
      { ...validClueRun, idleCompared: undefined },
      { ...validClueRun, diagnostics: undefined },
      { ...validClueRun, diagnostics: { ...validClueRun.diagnostics!, outcome: "missing" } },
      { ...validClueRun, diagnostics: { ...validClueRun.diagnostics!, outcome: "idle_matched" } },
      { ...validClueRun, diagnostics: { ...validClueRun.diagnostics!, result: "indistinct" } },
      { ...validClueRun, diagnostics: { ...validClueRun.diagnostics!, result: "identical" } },
      { ...validClueRun, frames: validClueRun.frames.map(f => f.role === "after" ? { ...f, bytes: validClueRun.frames[0]!.bytes } : f) },
      { ...validClueRun, frames: validClueRun.frames.map(f => f.role === "after" ? { ...f, atMs: -30 } : f) },
      { ...validClueRun, frames: validClueRun.frames.map(f => f.role === "after" ? { ...f, changedFraction: 0 } : f) },
    ];
    for (const bad of rejectCases) {
      expect(restrictedResultSequence(bad)).toBeUndefined();
      expect(numberedActionFrames(manifest.frames.map(() => ({ byteLength: 500 })), makeChecked([bad], { sourceRev }))).toEqual([]);
    }

    // Valid restricted clue admits ONLY before & after (2 frames, never peak!), marked result_only.
    const experience = makeChecked([validClueRun], { sourceRev });
    const numbered = numberedActionFrames(manifest.frames.map(() => ({ byteLength: 500 })), experience);
    expect(numbered.map(n => `${n.slotLabel}:${n.sample.role}:${Boolean(n.sample.restrictedClue)}`)).toEqual([
      "Frame 4:before:true",
      "Frame 5:after:true",
    ]);

    // Model attempting to certify action OR contact from restricted clue frames MUST fail closed with separated feedback!
    let capturedPacket: BlindVisualCriticPacket | undefined;
    const res = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev, catalog: [{ quote: "轻触拉杆", views: ["mobile"], mode: "motion" }] },
      experience,
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames(packet) {
          capturedPacket = packet;
          return {
            ...passingVerdictBase,
            observations: [
              { sourceId: reqId, quote: "轻触拉杆", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5"], observation: "Gate unlocked after tap" },
              { sourceId: reqId, quote: "解锁闸门", kind: "visual", during: "轻触拉杆", aspect: "contact", status: "seen", frames: ["Frame 5"], region: [0.2, 0.2, 0.6, 0.6], observation: "Claimed contact from after frame" },
            ],
          };
        },
      },
    });
    expect(capturedPacket?.frames).toHaveLength(5); // 3 originals + 2 restricted clue frames (before, after)
    expect(capturedPacket?.userPrompt).toContain('"scope":"result_only"');
    expect(capturedPacket?.userPrompt).toContain('"resultOnlyClues":');
    expect(capturedPacket?.userPrompt).toContain('"resultConfirmedOnlyViews":["mobile"]');
    expect(capturedPacket?.userPrompt).not.toContain('"replaySequences":[{"quote":"轻触拉杆"');
    expect(res.gatePassed).toBe(false);
    const actionObs = res.verdict.coverage!.items.find(i => i.kind === "action")!;
    const contactObs = res.verdict.coverage!.items.find(i => i.aspect === "contact")!;
    expect(actionObs.status).toBe("unobserved");
    expect(actionObs.observation).toMatch(/Before\/after result was confirmed and visually distinct on mobile.*distinct transition/i);
    expect(contactObs.status).toBe("unobserved");
    expect(contactObs.observation).toMatch(/Before\/after result clues cannot establish transition form or contact visibility/i);

    // Also verify desktop observed + mobile restricted clue gives separated missing-view feedback (keep working controls!).
    const desktopObs = makeActionRun({
      id: "lever-desktop", action: "轻触拉杆", viewportId: "desktop", seed: 40, idleCompared: true,
      diagnostics: makeObservedDiagnostics(),
    });
    const dualRes = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev, catalog: [{ quote: "轻触拉杆", views: ["desktop", "mobile"], mode: "motion" }] },
      experience: makeChecked([desktopObs, validClueRun], { sourceRev }),
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames() {
          return {
            ...passingVerdictBase,
            observations: [
              { sourceId: reqId, quote: "轻触拉杆", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5", "Frame 6"], observation: "Desktop lever pulls smoothly" },
              { sourceId: reqId, quote: "解锁闸门", kind: "state", status: "seen", frames: ["Frame 6"], observation: "Gate opened" },
            ],
          };
        },
      },
    });
    expect(dualRes.gatePassed).toBe(false);
    expect(dualRes.verdict.coverage!.items.find(i => i.kind === "action")?.observation)
      .toMatch(/Before\/after result was confirmed on mobile.*verified transition replay is still missing on mobile.*Keep working controls/i);
  });

  it("enforces revocation and source/artifact changes without leaking or invoking hidden calls", async () => {
    const { baseDir, manifest } = await createManifestFixture({ frameCount: 3 });
    const prompt = "轻触拉杆";
    const reqId = briefRequirements(prompt)[0]!.id;
    const clueRun = makeActionRun({
      id: "lever-mobile", action: "轻触拉杆", viewportId: "mobile", seed: 10,
      status: "insufficient", basis: "declared", idleCompared: true,
      diagnostics: {
        outcome: "confirmed", transition: "indistinct", result: "distinct",
        contactVisibility: "unverified", failureCode: "indistinct_transition_vs_idle",
      },
    });

    // Source revision mismatch fails closed before any model call!
    let calls = 0;
    const wrongSource = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev },
      experience: makeChecked([clueRun], { sourceRev: "0".repeat(64) }),
      adapter: { modelId: "blind", async evaluateBlindFrames() { calls++; return passingVerdictBase; } },
    });
    expect(calls).toBe(0);
    expect(wrongSource.verdict.decision).toBe("pending_visual_review");
    expect(wrongSource.verdict.blindIsolationVerified).toBe(false);

    // Never send even the originals when the attached replay is for a different build.
    const wrongArtifact = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev },
      experience: makeChecked([clueRun], { artifactDigestHex: "9".repeat(64), sourceRev }),
      adapter: { modelId: "blind", async evaluateBlindFrames() { calls++; return passingVerdictBase; } },
    });
    expect(calls).toBe(0);
    expect(wrongArtifact.gatePassed).toBe(false);
    expect(wrongArtifact.verdict.decision).toBe("pending_visual_review");
    expect(wrongArtifact.verdict.blindIsolationVerified).toBe(false);

    // A review with no attached replay still sends exactly the verified originals.
    let receivedFrames = 0;
    let receivedPrompt = "";
    await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev },
      adapter: {
        modelId: "blind",
        async evaluateBlindFrames(packet) {
          receivedFrames = packet.frames.length;
          receivedPrompt = packet.userPrompt;
          return {
            ...passingVerdictBase,
            observations: [{ sourceId: reqId, quote: "轻触拉杆", kind: "action", status: "unobserved", frames: [], observation: "Not observed" }],
          };
        },
      },
    });
    expect(receivedFrames).toBe(3); // originals only
    expect(receivedPrompt).not.toContain("resultOnlyClues");

    // Revoked current() before call makes 0 model calls!
    let revokedCalls = 0;
    const revoked = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: prompt,
      intent: { sourceRev, current: () => false },
      experience: makeChecked([clueRun], { sourceRev }),
      adapter: { modelId: "blind", async evaluateBlindFrames() { revokedCalls++; return passingVerdictBase; } },
    });
    expect(revokedCalls).toBe(0);
    expect(revoked.verdict.decision).toBe("pending_visual_review");

    // 4-tier exposure ordering: in_frame > edge_clipped > offscreen (3D telemetry with 0 rising/meeting parts)!
    const offscreen3D = makeActionRun({
      id: "crane-offscreen", action: "吊钩落锁", viewportId: "desktop", seed: 40, idleCompared: true,
      peakStudy: makeStudy([{ key: "p99999999", bounds: [0.1, 0.1, 0.3, 0.3], meeting: false }]),
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 0, unclippedRisingParts: 0, clippedRisingParts: 0, selectedExposureScore: 0 }),
      }),
    });
    const partialClipped = makeActionRun({
      id: "crane-clipped", action: "吊钩落锁", viewportId: "mobile", seed: 50, idleCompared: true,
      peakStudy: makeStudy([
        { key: "p88888881", bounds: [0.4, 0.82, 0.7, 1], clipped: true },
        { key: "p88888882", bounds: [0.55, 0.85, 0.85, 1], clipped: true },
      ]),
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 2, unclippedRisingParts: 0, clippedRisingParts: 2, selectedExposureScore: 0.2 }),
      }),
    });
    const pickPartialOverOffscreen = numberedActionFrames([{ byteLength: 100 }], makeChecked([offscreen3D, partialClipped], { sourceRev }));
    expect(pickPartialOverOffscreen.slice(0, 3).map(s => s.sample.actionId)).toEqual(["crane-clipped", "crane-clipped", "crane-clipped"]);
  });

  it("uses the single authorized overflow read to supply an unshown in-frame contact sequence and reopens deterministically", async () => {
    const { baseDir, manifest } = await createManifestFixture({ frameCount: 12 });
    const names = ["动作一", "动作二", "动作三", "动作四", "夹爪咬合"];
    const fullPrompt = names.join("。");
    const fillers = names.slice(0, 4).map((name, i) =>
      makeActionRun({ id: `f-${i}`, action: name, viewportId: "desktop", seed: 10 + i * 5, idleCompared: true, diagnostics: makeObservedDiagnostics() }),
    );
    // 5th action has clipped desktop first, in-frame mobile second; 12 + 4*3 = 24 fills Packet 1 so 5th action overflows!
    const clampClipped = makeActionRun({
      id: "clamp-desktop", action: "夹爪咬合", viewportId: "desktop", seed: 60, idleCompared: true,
      peakStudy: makeStudy([
        { key: "p55555555", bounds: [0.4, 0.8, 0.7, 1], clipped: true },
        { key: "p66666666", bounds: [0.5, 0.82, 0.8, 1], clipped: true },
      ]),
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 2, unclippedRisingParts: 0, clippedRisingParts: 2, selectedExposureScore: 0.2 }),
      }),
    });
    const clampInFrame = makeActionRun({
      id: "clamp-mobile", action: "夹爪咬合", viewportId: "mobile", seed: 70, idleCompared: true,
      peakStudy: makeStudy([
        { key: "p55555555", bounds: [0.2, 0.3, 0.5, 0.65] },
        { key: "p66666666", bounds: [0.45, 0.35, 0.75, 0.7] },
      ]),
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 2, unclippedRisingParts: 2, clippedRisingParts: 0, selectedExposureScore: 0.9, promotedForExposure: true }),
      }),
    });
    const experience = makeChecked([...fillers, clampClipped, clampInFrame], { sourceRev });
    const packets: BlindVisualCriticPacket[] = [];
    const res = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: fullPrompt,
      intent: { sourceRev, authorized: () => true }, experience,
      adapter: {
        modelId: "blind", approvedReviewGroups: true,
        async evaluateBlindFrames(packet) {
          packets.push(packet);
          if (packets.length === 1) {
            return {
              ...passingVerdictBase,
              observations: briefRequirements(fullPrompt).map(({ id, text }, i) => ({
                sourceId: id, quote: text, kind: "action",
                status: i < 4 ? "seen" : "unobserved",
                frames: i < 4 ? [13 + i * 3, 14 + i * 3, 15 + i * 3].map(n => `Frame ${n}`) : [],
                observation: i < 4 ? "Observed cleanly" : "Not in first packet",
              })),
            };
          }
          // Overflow packet MUST have selected clampInFrame (mobile), NOT clampClipped (desktop)!
          expect(packet.frames).toHaveLength(3);
          expect(packet.frames[1]!.bytes.equals(clampInFrame.frames[1]!.bytes)).toBe(true);
          expect(packet.userPrompt).toContain('"framingHint":"in_frame"');
          const clampReq = briefRequirements(fullPrompt)[4]!;
          return {
            confidence: 0.9,
            observations: [
              { sourceId: clampReq.id, quote: clampReq.text, kind: "action", status: "seen", frames: ["Frame 25", "Frame 26", "Frame 27"], observation: "Jaws close in mobile in-frame sequence" },
              { sourceId: clampReq.id, quote: clampReq.text, kind: "subject", during: clampReq.text, aspect: "shape", status: "seen", frames: ["Frame 26"], region: [0.2, 0.3, 0.5, 0.65], observation: "Left jaw profile" },
              { sourceId: clampReq.id, quote: clampReq.text, kind: "visual", during: clampReq.text, aspect: "shape", status: "seen", frames: ["Frame 26"], region: [0.45, 0.35, 0.75, 0.7], observation: "Right jaw profile" },
              { sourceId: clampReq.id, quote: clampReq.text, kind: "visual", during: clampReq.text, aspect: "contact", status: "seen", frames: ["Frame 26"], region: [0.4, 0.4, 0.58, 0.6], observation: "Teeth interlock cleanly without gap" },
            ],
          };
        },
      },
    });
    expect(packets).toHaveLength(2); // Exactly 1 overflow read, no hidden extra calls!
    expect(res.secondReadUsed).toBe(true);
    expect(res.gatePassed).toBe(true);

    // Reopening from savedVerdict verifies every overflow byte with 0 model calls!
    const reopened = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: fullPrompt,
      intent: { sourceRev }, experience, savedVerdict: res.verdict,
      adapter: { modelId: "blind", async evaluateBlindFrames() { throw new Error("unexpected call"); } },
    });
    expect(reopened.reusedVerdict).toBe(true);
    expect(reopened.gatePassed).toBe(true);

    // Revoking authorized() before overflow skips the second read cleanly!
    const revokedPackets: BlindVisualCriticPacket[] = [];
    const revokedRes = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: fullPrompt,
      intent: { sourceRev, authorized: () => false }, experience,
      adapter: {
        modelId: "blind", approvedReviewGroups: true,
        async evaluateBlindFrames(packet) {
          revokedPackets.push(packet);
          return {
            ...passingVerdictBase,
            observations: briefRequirements(fullPrompt).map(({ id, text }, i) => ({
              sourceId: id, quote: text, kind: "action",
              status: i < 4 ? "seen" : "unobserved",
              frames: i < 4 ? [13 + i * 3, 14 + i * 3, 15 + i * 3].map(n => `Frame ${n}`) : [],
              observation: i < 4 ? "Observed cleanly" : "Not in first packet",
            })),
          };
        },
      },
    });
    expect(revokedPackets).toHaveLength(1);
    expect(revokedRes.gatePassed).toBe(false);
  });

  it("uses overflow read to supply an unshown in-frame contact sequence when Packet 1 only had an edge-clipped peak", async () => {
    const prompt = "扣合卡扣固定盖板";
    const reqId = briefRequirements(prompt)[0]!.id;
    const desktopClipped = makeActionRun({
      id: "buckle-d", action: "扣合卡扣", viewportId: "desktop", seed: 10, idleCompared: true,
      peakStudy: makeStudy([
        { key: "p77777771", bounds: [0.4, 0.82, 0.7, 1], clipped: true },
        { key: "p77777772", bounds: [0.55, 0.85, 0.85, 1], clipped: true },
      ]),
      diagnostics: makeObservedDiagnostics({
        selection: makeSelection({ risingParts: 2, unclippedRisingParts: 0, clippedRisingParts: 2, selectedExposureScore: 0.2 }),
      }),
    });
    // Make mobileInFrame exceed Packet 1 remaining byte budget (with a 1MB original) while fitting overflow's fresh 32MB budget.
    const fillerOrigins = await createManifestFixture({ frameCount: 3 });
    const padPng = (seed: number, padBytes: number) => Buffer.concat([makePng(seed), Buffer.alloc(padBytes, seed & 255)]);
    const mobileInFrame: CheckedAction = {
      ...makeActionRun({
        id: "buckle-m", action: "扣合卡扣", viewportId: "mobile", seed: 30, idleCompared: true,
        peakStudy: makeStudy([
          { key: "p77777771", bounds: [0.2, 0.3, 0.5, 0.65] },
          { key: "p77777772", bounds: [0.45, 0.35, 0.75, 0.7] },
        ]),
        diagnostics: makeObservedDiagnostics({
          selection: makeSelection({ risingParts: 2, unclippedRisingParts: 2, clippedRisingParts: 0, selectedExposureScore: 0.9, promotedForExposure: true }),
        }),
      }),
      frames: [
        { role: "before", atMs: -20, uncertaintyMs: 12, bytes: padPng(31, 10_800_000), changedFraction: 0 },
        {
          role: "peak", atMs: 360, uncertaintyMs: 12, bytes: padPng(32, 10_800_000), changedFraction: 0.7,
          partStudy: makeStudy([
            { key: "p77777771", bounds: [0.2, 0.3, 0.5, 0.65] },
            { key: "p77777772", bounds: [0.45, 0.35, 0.75, 0.7] },
          ]),
        },
        { role: "after", atMs: 900, uncertaintyMs: 12, bytes: padPng(33, 10_800_000), changedFraction: 0.5 },
      ],
    };
    const bigOrigPath = path.join(fillerOrigins.baseDir, fillerOrigins.manifest.frames[0]!.relPath);
    const bigOrigBytes = padPng(200, 2_000_000);
    await writeFile(bigOrigPath, bigOrigBytes);
    const tightManifest: VisualReviewEvidenceManifest = {
      ...fillerOrigins.manifest,
      frames: fillerOrigins.manifest.frames.map((f, i) => i === 0 ? { ...f, sha256Hex: sha256Hex(bigOrigBytes) } : f),
    };
    const experience = makeChecked([desktopClipped, mobileInFrame], { sourceRev });
    const packets: BlindVisualCriticPacket[] = [];
    const res = await evaluateBlindVisualCritic({
      manifest: tightManifest, evidenceBaseDir: fillerOrigins.baseDir, originalPrompt: prompt,
      intent: { sourceRev, authorized: () => true }, experience,
      adapter: {
        modelId: "blind", approvedReviewGroups: true,
        async evaluateBlindFrames(packet) {
          packets.push(packet);
          if (packets.length === 1) {
            expect(packet.userPrompt).toContain('"framingHint":"edge_clipped"');
            return {
              ...passingVerdictBase,
              observations: [
                { sourceId: reqId, quote: "扣合卡扣", kind: "action", status: "seen", frames: ["Frame 4", "Frame 5", "Frame 6"], observation: "Buckle closes on desktop" },
                { sourceId: reqId, quote: "固定", kind: "visual", during: "扣合卡扣", aspect: "contact", status: "unverifiable", frames: [], observation: "Contact clipped at bottom edge on desktop" },
                { sourceId: reqId, quote: "盖板", kind: "subject", during: "扣合卡扣", aspect: "shape", status: "unobserved", frames: [], observation: "Lower lid edge clipped on desktop" },
                { sourceId: reqId, quote: "卡扣", kind: "subject", during: "扣合卡扣", aspect: "shape", status: "unobserved", frames: [], observation: "Clasp teeth clipped on desktop" },
              ],
            };
          }
          expect(packet.userPrompt).toContain('"framingHint":"in_frame"');
          return {
            confidence: 0.91,
            observations: [
              { sourceId: reqId, quote: "固定", kind: "visual", during: "扣合卡扣", aspect: "contact", status: "seen", frames: ["Frame 8"], region: [0.4, 0.4, 0.58, 0.6], observation: "Clasp locks flush against lid in mobile frame" },
              { sourceId: reqId, quote: "盖板", kind: "subject", during: "扣合卡扣", aspect: "shape", status: "seen", frames: ["Frame 8"], region: [0.2, 0.3, 0.5, 0.65], observation: "Full lid contour visible in frame" },
              { sourceId: reqId, quote: "卡扣", kind: "subject", during: "扣合卡扣", aspect: "shape", status: "seen", frames: ["Frame 8"], region: [0.45, 0.35, 0.75, 0.7], observation: "Full clasp latch visible in frame" },
            ],
          };
        },
      },
    });
    expect(packets).toHaveLength(2);
    expect(res.secondReadUsed).toBe(true);
    expect(res.gatePassed).toBe(true);

    // Reopen saved verdict deterministically with 0 calls!
    const reopened = await evaluateBlindVisualCritic({
      manifest: tightManifest, evidenceBaseDir: fillerOrigins.baseDir, originalPrompt: prompt,
      intent: { sourceRev }, experience, savedVerdict: res.verdict,
      adapter: { modelId: "blind", async evaluateBlindFrames() { throw new Error("unexpected read"); } },
    });
    expect(reopened.reusedVerdict).toBe(true);
    expect(reopened.gatePassed).toBe(true);
  });

  it("maintains blind A/B symmetry, prefers in-frame contact pairs, pairs complementary phases, and isolates result_only pairs", async () => {
    const aFix = await createManifestFixture({ artifactDigestHex: "a".repeat(64), seedOffset: 0 });
    const bFix = await createManifestFixture({ artifactDigestHex: "b".repeat(64), seedOffset: 1 });

    const desktopA = makeActionRun({
      id: "clamp-d", action: "夹爪合拢", viewportId: "desktop", seed: 10, planKey: "clamp-d", peakAtMs: 780,
      idleCompared: true,
      peakStudy: makeStudy([{ key: "p10000001", bounds: [0.4, 0.8, 0.7, 1], clipped: true }, { key: "p10000002", bounds: [0.5, 0.8, 0.8, 1], clipped: true }]),
      diagnostics: makeObservedDiagnostics({ selection: makeSelection({ risingParts: 2, unclippedRisingParts: 0, clippedRisingParts: 2, selectedExposureScore: 0.2 }) }),
    });
    const desktopB = makeActionRun({
      id: "clamp-d", action: "夹爪合拢", viewportId: "desktop", seed: 20, planKey: "clamp-d", peakAtMs: 780,
      idleCompared: true,
      peakStudy: makeStudy([{ key: "p10000001", bounds: [0.4, 0.8, 0.7, 1], clipped: true }, { key: "p10000002", bounds: [0.5, 0.8, 0.8, 1], clipped: true }]),
      diagnostics: makeObservedDiagnostics({ selection: makeSelection({ risingParts: 2, unclippedRisingParts: 0, clippedRisingParts: 2, selectedExposureScore: 0.2 }) }),
    });
    const mobileA = makeActionRun({
      id: "clamp-m", action: "夹爪合拢", viewportId: "mobile", seed: 30, planKey: "clamp-m", peakAtMs: 360,
      idleCompared: true,
      peakStudy: makeStudy([{ key: "p10000001", bounds: [0.2, 0.3, 0.5, 0.65] }, { key: "p10000002", bounds: [0.45, 0.35, 0.75, 0.7] }]),
      diagnostics: makeObservedDiagnostics({ selection: makeSelection({ risingParts: 2, unclippedRisingParts: 2, clippedRisingParts: 0, selectedExposureScore: 0.85, promotedForExposure: true }) }),
    });
    const mobileB = makeActionRun({
      id: "clamp-m", action: "夹爪合拢", viewportId: "mobile", seed: 40, planKey: "clamp-m", peakAtMs: 360,
      idleCompared: true,
      peakStudy: makeStudy([{ key: "p10000001", bounds: [0.2, 0.3, 0.5, 0.65] }, { key: "p10000002", bounds: [0.45, 0.35, 0.75, 0.7] }]),
      diagnostics: makeObservedDiagnostics({ selection: makeSelection({ risingParts: 2, unclippedRisingParts: 2, clippedRisingParts: 0, selectedExposureScore: 0.9, promotedForExposure: true }) }),
    });

    const expA = makeChecked([desktopA, mobileA], { artifactDigestHex: aFix.manifest.artifactDigestHex });
    const expB = makeChecked([desktopB, mobileB], { artifactDigestHex: bFix.manifest.artifactDigestHex });

    // Check exact A/B symmetry: swapping A & B selects identical (quote, role, viewport) order!
    const forward = matchedActionFrames(expA, expB, ["夹爪合拢"], 4);
    const reversed = matchedActionFrames(expB, expA, ["夹爪合拢"], 4);
    expect(forward.map(p => `${p.quote}:${p.viewport}:${p.role}`)).toEqual(reversed.map(p => `${p.quote}:${p.viewport}:${p.role}`));
    // Primary pair MUST be mobile (in-frame) peak, followed by complementary desktop peak (distinct phase/framing), then after/before!
    expect(forward[0]).toMatchObject({ quote: "夹爪合拢", viewport: "mobile", role: "peak" });
    expect(forward[1]).toMatchObject({ quote: "夹爪合拢", viewport: "desktop", role: "peak" });
    expect(forward[0]!.a.equals(reversed[0]!.b)).toBe(true);
    expect(forward[0]!.b.equals(reversed[0]!.a)).toBe(true);

    // Check result_only A/B pairing (A is insufficient with confirmed result, B is observed): NEVER pairs peak!
    const clueA = makeActionRun({
      id: "latch-m", action: "扣合门栓", viewportId: "mobile", seed: 50, planKey: "latch-m",
      status: "insufficient", basis: "declared", idleCompared: true,
      diagnostics: { outcome: "confirmed", transition: "indistinct", result: "distinct", contactVisibility: "unverified", failureCode: "indistinct_transition_vs_idle" },
    });
    const obsB = makeActionRun({
      id: "latch-m", action: "扣合门栓", viewportId: "mobile", seed: 60, planKey: "latch-m",
      status: "observed", basis: "declared", idleCompared: true,
      diagnostics: makeObservedDiagnostics(),
    });
    const resultOnlyPairs = matchedActionFrames(
      makeChecked([clueA], { artifactDigestHex: aFix.manifest.artifactDigestHex }),
      makeChecked([obsB], { artifactDigestHex: bFix.manifest.artifactDigestHex }),
      ["扣合门栓"], 4,
    );
    expect(resultOnlyPairs.map(p => `${p.role}:${p.scope}`)).toEqual(["after:result_only", "before:result_only"]);
    expect(resultOnlyPairs.some(p => p.role === "peak")).toBe(false);

    // End-to-end compareCandidatesBlindAB preserves blind isolation and respects authorization revocation!
    const packets: BlindPairwiseComparisonPacket[] = [];
    const abResult = await compareCandidatesBlindAB({
      candidateAId: "secret-baseline", candidateBId: "secret-candidate",
      manifestA: aFix.manifest, manifestB: bFix.manifest,
      evidenceBaseDirA: aFix.baseDir, evidenceBaseDirB: bFix.baseDir,
      originalPrompt: "夹爪合拢；扣合门栓", orderSeed: "deterministic-seed",
      actions: {
        baseline: makeChecked([desktopA, mobileA, clueA], { artifactDigestHex: aFix.manifest.artifactDigestHex }),
        candidate: makeChecked([desktopB, mobileB, obsB], { artifactDigestHex: bFix.manifest.artifactDigestHex }),
        quotes: ["夹爪合拢", "扣合门栓"],
        authorized: () => true,
      },
      adapter: {
        modelId: "blind-ab", approvedReviewGroups: true,
        async evaluateBlindFrames() { throw new Error("not used"); },
        async compareBlindPairwise(packet) {
          packets.push(packet);
          const leftIsB = packet.presentedOrder[0] === "B";
          return { winner: leftIsB ? "left" : "right", scoreDelta: leftIsB ? -10 : 10, rationale: "Clearer contact" };
        },
      },
    });
    expect(abResult.ok).toBe(true);
    expect(packets).toHaveLength(2);
    expect(packets[1]!.userPrompt).toContain('"viewport":"mobile"');
    expect(packets[1]!.userPrompt).toContain('"scope":"result_only"');
    expect(packets[1]!.userPrompt).not.toMatch(/secret-baseline|secret-candidate|planDigest|selectedExposureScore/);
    expect([...packets[1]!.leftFrames, ...packets[1]!.rightFrames].reduce((n, f) => n + f.byteLength, 0))
      .toBeLessThanOrEqual(MAX_VISUAL_REVIEW_BYTES);
  });

  it("breaks blind pair ties independently of input order and refuses ambiguous result-only evidence", () => {
    const action = "Lift";
    const run = (seed: number, viewportId: "desktop" | "mobile") =>
      makeActionRun({ action, seed, viewportId, idleCompared: true, diagnostics: makeObservedDiagnostics() });
    const a = makeChecked([run(1, "desktop"), run(5, "mobile")]);
    const b = makeChecked([run(9, "mobile"), run(13, "desktop")]);
    expect(matchedActionFrames(a, b, [action], 1)[0]!.a).toEqual(matchedActionFrames(b, a, [action], 1)[0]!.b);
    const clue = { ...run(17, "mobile"), status: "insufficient",
      diagnostics: makeObservedDiagnostics({ transition: "missing" }) };
    const reversible = { ...run(21, "mobile"), diagnostics: makeObservedDiagnostics({ result: "indistinct" }) };
    expect(matchedActionFrames(makeChecked([clue]), makeChecked([reversible]), [action], 4)).toEqual([]);
    expect(matchedActionFrames(makeChecked([clue]), b, [action], 1)).toEqual([]);
    expect(restrictedResultSequence({ ...clue, frames: [...clue.frames].reverse() })).toBeUndefined();
    const ordered = run(25, "mobile");
    expect(observedSequence({ ...ordered, frames: [...ordered.frames].reverse() })).toBeUndefined();
    for (const atMs of [Number.NaN, 890]) {
      const frames = ordered.frames.map(f => f.role === "peak" ? { ...f, atMs } : f);
      expect(observedSequence({ ...ordered, frames })).toBeUndefined();
      expect(restrictedResultSequence({ ...clue, frames })).toBeUndefined();
    }
  });

  it("stays backward compatible with legacy protocol runs that omit diagnostics and idleCompared", () => {
    // Legacy desktop run has majority edge-clipped novel meeting parts; legacy mobile has unclipped novel meeting parts.
    const beforeStudy = makeStudy([{ key: "p00000001", bounds: [0.1, 0.2, 0.3, 0.5] }]);
    const legacyDesktop = makeActionRun({
      id: "legacy-d", action: "拉动滑槽", viewportId: "desktop", seed: 10,
      beforeStudy,
      peakStudy: makeStudy([
        { key: "p00000001", bounds: [0.1, 0.2, 0.3, 0.5] },
        { key: "p00000002", bounds: [0.4, 0.8, 0.65, 1], clipped: true },
        { key: "p00000003", bounds: [0.5, 0.82, 0.78, 1], clipped: true },
      ]),
    });
    const legacyMobile = makeActionRun({
      id: "legacy-m", action: "拉动滑槽", viewportId: "mobile", seed: 20,
      beforeStudy,
      peakStudy: makeStudy([
        { key: "p00000001", bounds: [0.1, 0.2, 0.3, 0.5] },
        { key: "p00000002", bounds: [0.25, 0.4, 0.55, 0.72] },
        { key: "p00000003", bounds: [0.45, 0.45, 0.75, 0.78] },
      ]),
    });
    const legacyInsufficient = makeActionRun({
      id: "legacy-ins", action: "未观测动作", viewportId: "mobile", seed: 30, status: "insufficient",
    });
    expect(observedSequence(legacyDesktop)).toHaveLength(3);
    expect(observedSequence(legacyMobile)).toHaveLength(3);
    expect(restrictedResultSequence(legacyInsufficient)).toBeUndefined();

    const numbered = numberedActionFrames([{ byteLength: 100 }], makeChecked([legacyDesktop, legacyMobile, legacyInsufficient]));
    expect(numbered.slice(0, 3).map(s => s.sample.actionId)).toEqual(["legacy-m", "legacy-m", "legacy-m"]);
    expect(numbered.slice(3, 6).map(s => s.sample.actionId)).toEqual(["legacy-d", "legacy-d", "legacy-d"]);
    expect(numbered.some(s => s.sample.actionId === "legacy-ins")).toBe(false);
  });

  it("handles sparse protocol selection metrics for 2D and zero-rise 3D runs without NaN or misclassified depth telemetry", () => {
    const beforePng = makePng(11, 40, 30);
    const peakPng = makePng(22, 40, 30);
    const afterPng = makePng(33, 40, 30);
    const beforeSha = sha256Hex(beforePng);
    const peakSha = sha256Hex(peakPng);
    const afterSha = sha256Hex(afterPng);
    const parsed2d = ActionEvidenceSchema.parse({
      id: "crane-2d",
      action: "展开翅膀",
      expected: "Wings open cleanly",
      viewportId: "desktop",
      width: 40,
      height: 30,
      mode: "motion",
      basis: "declared",
      status: "observed",
      reason: "Trusted controls, distinct ordered frames and state consequence differ from idle",
      planDigestHex: sha256Hex("crane-2d"),
      inputs: [
        { step: 0, control: "KeyE", down: true, atMs: 0 },
        { step: 0, control: "KeyE", down: false, atMs: 180 },
      ],
      frames: [
        { role: "before", path: `experience-1/${beforeSha}.png`, sha256Hex: beforeSha, atMs: -10, uncertaintyMs: 5, tick: 1, phase: "playing", changedFraction: 0, changes: [] },
        { role: "peak", path: `experience-1/${peakSha}.png`, sha256Hex: peakSha, atMs: 120, uncertaintyMs: 10, tick: 8, phase: "playing", changedFraction: 0.25, changes: [] },
        { role: "after", path: `experience-1/${afterSha}.png`, sha256Hex: afterSha, atMs: 240, uncertaintyMs: 10, tick: 15, phase: "playing", changedFraction: 0.2, changes: [] },
      ],
      idleCompared: true,
      captures: 6,
      elapsedMs: 1200,
      diagnostics: {
        outcome: "confirmed",
        transition: "distinct",
        result: "distinct",
        contactVisibility: "unverified",
        failureCode: "none",
        selection: { candidateCount: 4, selectedAtMs: 120 },
      },
    });
    const run2d: CheckedAction = {
      ...parsed2d,
      frames: parsed2d.frames.map(({ crop: _crop, ...frame }, index) => ({
        ...frame,
        bytes: [beforePng, peakPng, afterPng][index]!,
      })),
    };
    const summary2d = actionExposureSummary(run2d);
    expect(summary2d.hasDepthTelemetry).toBe(false);
    expect(summary2d.framing).toBe("unknown");
    expect(summary2d.risingParts).toBe(0);
    expect(summary2d.unclippedRisingParts).toBe(0);
    expect(summary2d.clippedRisingParts).toBe(0);
    expect(summary2d.selectedExposureScore).toBe(0);
    expect(Number.isFinite(summary2d.selectedExposureScore)).toBe(true);

    // A 3D off-screen run with zero rising parts must rank below a neutral 2D run.
    const offscreen3d = makeActionRun({
      id: "offscreen-3d", action: "展开翅膀", viewportId: "mobile", seed: 44,
      idleCompared: true,
      peakStudy: makeStudy([]),
      diagnostics: makeObservedDiagnostics({
        selection: { candidateCount: 4, selectedAtMs: 120, risingParts: 0, unclippedRisingParts: 0, clippedRisingParts: 0, selectedExposureScore: 0, promotedForExposure: false },
      }),
    });
    expect(actionExposureSummary(offscreen3d).hasDepthTelemetry).toBe(true);
    expect(rankObservedRunsForAction([offscreen3d, run2d]).map(r => r.id)).toEqual(["crane-2d", "offscreen-3d"]);

    // When selection omits risingParts on a 3D capture that has partStudy novel meeting parts, fall back to partStudy counts.
    const fallback3d = makeActionRun({
      id: "fallback-3d", action: "展开翅膀", viewportId: "desktop", seed: 55,
      idleCompared: true,
      beforeStudy: makeStudy([{ key: "p00000001", bounds: [0.1, 0.2, 0.3, 0.5] }]),
      peakStudy: makeStudy([
        { key: "p00000001", bounds: [0.1, 0.2, 0.3, 0.5] },
        { key: "p00000002", bounds: [0.25, 0.3, 0.55, 0.65] },
        { key: "p00000003", bounds: [0.45, 0.35, 0.75, 0.7] },
      ]),
      diagnostics: {
        outcome: "confirmed",
        transition: "distinct",
        result: "distinct",
        contactVisibility: "unverified",
        selection: { candidateCount: 4, selectedAtMs: 120 },
      },
    });
    const fallbackSummary = actionExposureSummary(fallback3d);
    expect(fallbackSummary.hasDepthTelemetry).toBe(true);
    expect(fallbackSummary.risingParts).toBe(2);
    expect(fallbackSummary.unclippedRisingParts).toBe(2);
    expect(fallbackSummary.framing).toBe("in_frame");
  });

  it("never substitutes a different device or a discrete result for an established motion", () => {
    const prior = makeActionRun({ action: "Spin", viewportId: "mobile", seed: 10 });
    const desktop = makeActionRun({ action: "Spin", viewportId: "desktop", seed: 20 });
    const coverage = (run: CheckedAction) => ({
      sourceRev: sha256Hex(run.id), intentDigestHex: sha256Hex("intent"), items: [{
        id: "action", sourceId: "req", quote: "Spin", kind: "action" as const, status: "seen" as const,
        observation: "Visible turn", frames: run.frames.map((_, i) => "Frame " + (i + 1)),
        digests: run.frames.map(f => sha256Hex(f.bytes)),
        sequence: { viewport: run.viewportId, mode: "motion" as const, planDigestHex: run.planDigestHex },
      }],
    });
    const check = (runs: CheckedAction[], views: string[]) => assessCoverageRegression(
      coverage(prior), coverage(desktop),
      summarizeCandidateActionEvidence(makeChecked(runs), [{ quote: "Spin", mode: "motion", views }], ["Spin"]),
    ).regressed;
    const failed = { ...prior, status: "insufficient" };
    const discrete = makeActionRun({ action: "Spin", viewportId: "mobile", mode: "discrete", seed: 30 });
    expect(check([desktop, prior], ["desktop", "mobile"])).toBe(false);
    expect(check([desktop], ["desktop"])).toBe(true);
    expect(check([desktop, failed], ["desktop", "mobile"])).toBe(true);
    expect(check([desktop, failed, discrete], ["desktop", "mobile"])).toBe(true);
  });

  it("does not trade away the clearer clipped transition for an off-screen distinct result", () => {
    const runs = (seed: number) => [
      makeActionRun({ action: "Wave", viewportId: "desktop", seed, idleCompared: true,
        diagnostics: makeObservedDiagnostics({ result: "distinct", selection: makeSelection({
          risingParts: 5, unclippedRisingParts: 0, clippedRisingParts: 5,
        }) }) }),
      makeActionRun({ action: "Wave", viewportId: "mobile", seed: seed + 5, idleCompared: true,
        diagnostics: makeObservedDiagnostics({ result: "indistinct", selection: makeSelection({
          risingParts: 5, unclippedRisingParts: 2, clippedRisingParts: 3,
        }) }) }),
    ];
    const a = runs(1), b = runs(20).reverse();
    for (const [left, right] of [[a, b], [b, a]] as const) {
      expect(rankObservedRunsForAction(left)[0]?.viewportId).toBe("mobile");
      expect(matchedActionFrames(makeChecked(left), makeChecked(right), ["Wave"], 1)[0]?.viewport).toBe("mobile");
    }
  });

  it("prefers in-frame runs with visually distinct end-state result over indistinct-result peers (G2 mag desktop vs mobile) without breaking exposure tier precedence or A/B symmetry", () => {
    // Exact G2 v1 reload exposure/diagnostic profile:
    // - mag/desktop: in_frame, result=distinct, rising=11, unclipped=7, clipped=4, score=0.5787
    // - mag/mobile:  in_frame, result=indistinct, rising=16, unclipped=10, clipped=6, score=1.0443
    const magDesktop = makeActionRun({
      id: "mag-desktop", action: "换弹动作", viewportId: "desktop", seed: 10, planKey: "mag-d",
      idleCompared: true,
      diagnostics: makeObservedDiagnostics({
        result: "distinct",
        selection: makeSelection({ risingParts: 11, unclippedRisingParts: 7, clippedRisingParts: 4, selectedExposureScore: 0.5787, promotedForExposure: false }),
      }),
    });
    const magMobile = makeActionRun({
      id: "mag-mobile", action: "换弹动作", viewportId: "mobile", seed: 20, planKey: "mag-m",
      idleCompared: true,
      diagnostics: makeObservedDiagnostics({
        result: "indistinct",
        selection: makeSelection({ risingParts: 16, unclippedRisingParts: 10, clippedRisingParts: 6, selectedExposureScore: 1.0443, promotedForExposure: false }),
      }),
    });

    // Regardless of input order, the complete result=distinct in-frame run ranks ahead of the indistinct-result peer.
    expect(rankObservedRunsForAction([magDesktop, magMobile]).map(r => r.id)).toEqual(["mag-desktop", "mag-mobile"]);
    expect(rankObservedRunsForAction([magMobile, magDesktop]).map(r => r.id)).toEqual(["mag-desktop", "mag-mobile"]);

    // In-frame (even indistinct-result) MUST still outrank an edge-clipped run (even distinct-result).
    const magDesktopClipped = makeActionRun({
      id: "mag-desktop-clipped", action: "换弹动作", viewportId: "desktop", seed: 30, planKey: "mag-dc",
      idleCompared: true,
      diagnostics: makeObservedDiagnostics({
        result: "distinct",
        selection: makeSelection({ risingParts: 6, unclippedRisingParts: 1, clippedRisingParts: 5, selectedExposureScore: 0.25, promotedForExposure: false }),
      }),
    });
    expect(rankObservedRunsForAction([magDesktopClipped, magMobile]).map(r => r.id)).toEqual(["mag-mobile", "mag-desktop-clipped"]);

    // Matched A/B action pairing stays strictly commutative and prefers the both-distinct-result in-frame pair.
    const magDesktopB = makeActionRun({
      id: "mag-desktop", action: "换弹动作", viewportId: "desktop", seed: 40, planKey: "mag-d",
      idleCompared: true,
      diagnostics: makeObservedDiagnostics({
        result: "distinct",
        selection: makeSelection({ risingParts: 11, unclippedRisingParts: 7, clippedRisingParts: 4, selectedExposureScore: 0.59, promotedForExposure: false }),
      }),
    });
    const magMobileB = makeActionRun({
      id: "mag-mobile", action: "换弹动作", viewportId: "mobile", seed: 50, planKey: "mag-m",
      idleCompared: true,
      diagnostics: makeObservedDiagnostics({
        result: "indistinct",
        selection: makeSelection({ risingParts: 16, unclippedRisingParts: 10, clippedRisingParts: 6, selectedExposureScore: 1.05, promotedForExposure: false }),
      }),
    });
    const expA = makeChecked([magMobile, magDesktop], { artifactDigestHex: "a".repeat(64) });
    const expB = makeChecked([magDesktopB, magMobileB], { artifactDigestHex: "b".repeat(64) });
    const forward = matchedActionFrames(expA, expB, ["换弹动作"], 2);
    const reversed = matchedActionFrames(expB, expA, ["换弹动作"], 2);
    expect(forward[0]).toMatchObject({ quote: "换弹动作", viewport: "desktop", role: "peak" });
    expect(forward.map(p => `${p.quote}:${p.viewport}:${p.role}`)).toEqual(reversed.map(p => `${p.quote}:${p.viewport}:${p.role}`));
  });
});
