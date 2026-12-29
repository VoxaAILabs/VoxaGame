import { describe, expect, it } from "vitest";
import {
  PlaytestEvidenceSchema,
  TerminalPlaytestSchema,
  UI_CRAFT_REPORT_VERSION,
  UNWAIVABLE_SHELL_ERROR_CODES,
  UiAuditIssueCodeSchema,
  collectUiCraftFindings,
  evaluatePromotionGate,
  formatPlaytestFailureDiagnosisZh,
  hasCompleteFightingUiCraftFrames,
  isConsoleErrorWaived,
  isVisuallyDeliverable,
  observeVisualQuality,
  VisualCriticDimensionIdSchema,
  VisualCriticVerdictSchema,
  resolveCanonicalUiCraftReport,
  resolvePlayabilityStatus,
  resolveVisualDeliveryStatus,
  resolveVisualGateMode,
  type PlaytestEvidence,
  type PlaytestProfile,
  type UiCraftFinding,
  type UiCraftMeasurement,
  type UiCraftReport,
  type ViewportId,
} from "./index.js";

const DIGEST = "a".repeat(64);
const OTHER_DIGEST = "b".repeat(64);
const HEX_DIGITS = "0123456789abcdef";
const HASH = (indexOrChar: number | string) => {
  const ch = typeof indexOrChar === "number" ? HEX_DIGITS[indexOrChar % HEX_DIGITS.length]! : indexOrChar;
  return ch.repeat(64);
};

function makeFightingProfile(viewports: readonly ViewportId[] = ["desktop", "mobile", "mobile-landscape"]): PlaytestProfile {
  return {
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    uiCraftProfile: "fighting-ui-v1",
    viewports: viewports.map((id) =>
      id === "desktop"
        ? { id, width: 1280, height: 720, isMobile: false, hasTouch: false }
        : id === "mobile"
          ? { id, width: 390, height: 844, isMobile: true, hasTouch: true }
          : { id, width: 844, height: 390, isMobile: true, hasTouch: true },
    ),
    bootTimeoutMs: 10_000,
    requiresWebGL: true,
    requiresPressMakeHook: true,
    mandatoryAssertions: ["boot_no_errors"],
    defaultSeed: 42,
    defaultSceneId: "arena",
  };
}

function makeDefaultV2Measurements(
  viewportId: ViewportId,
  beforeFrame: { path: string; sha256Hex: string; tick: number },
): UiCraftMeasurement[] {
  if (viewportId === "desktop") {
    return [
      {
        id: "desktop_round_timer_center",
        status: "pass",
        measuredValue: 0.5,
        threshold: 19.2,
        contentWidthCss: 1280,
        tick: beforeFrame.tick,
        screenshotRef: beforeFrame.path,
        screenshotSha256Hex: beforeFrame.sha256Hex,
        detail: "Centered at 50.0% (drift 0.5px <= 19.2px).",
      },
    ];
  }
  if (viewportId === "mobile") {
    return [
      {
        id: "mobile_portrait_fighter_height",
        status: "pass",
        actorId: "hero",
        measuredValue: 0.245,
        threshold: 0.2,
        tick: beforeFrame.tick,
        screenshotRef: beforeFrame.path,
        screenshotSha256Hex: beforeFrame.sha256Hex,
        detail: "Visible portrait body height: hero=24.5%, rival=25.1% (min 20%).",
      },
      {
        id: "first_action_hint_non_overlap",
        status: "pass",
        measuredValue: 0,
        threshold: 0,
        tick: beforeFrame.tick,
        screenshotRef: beforeFrame.path,
        screenshotSha256Hex: beforeFrame.sha256Hex,
        detail: "First-action hint clears all active fighter/focus bounds.",
      },
    ];
  }
  return [
    {
      id: "first_action_hint_non_overlap",
      status: "pass",
      measuredValue: 0,
      threshold: 0,
      tick: beforeFrame.tick,
      screenshotRef: beforeFrame.path,
      screenshotSha256Hex: beforeFrame.sha256Hex,
      detail: "First-action hint clears all active fighter/focus bounds.",
    },
  ];
}

function makeCompleteUiCraftReport(
  viewports: readonly ViewportId[],
  overrides?: {
    policyVersion?: UiCraftReport["policyVersion"];
    artifactDigestHex?: string | undefined;
    verdict?: UiCraftReport["verdict"];
    status?: UiCraftReport["status"];
    topFindings?: UiCraftFinding[];
    viewportFindings?: Partial<Record<ViewportId, UiCraftFinding[]>>;
    omitRole?: { viewportId: ViewportId; role: "title" | "title-world" | "before-hit" | "hold" | "settled" };
    omitMeasurement?: { viewportId: ViewportId; id: UiCraftMeasurement["id"] };
    viewportMeasurements?: Partial<Record<ViewportId, UiCraftMeasurement[]>>;
    includeNoHintFrame?: ViewportId;
  },
): UiCraftReport {
  const policyVersion = overrides?.policyVersion ?? UI_CRAFT_REPORT_VERSION;
  const reports = viewports.flatMap((viewportId, idx) => {
    const base = idx * 6;
    const menuFrames = [
      { role: "title" as const, path: `evidence/frames/ui-craft-${viewportId}-title.png`, sha256Hex: HASH(base), tick: 4, seed: 42, sceneId: "arena" },
      { role: "title-world" as const, path: `evidence/frames/ui-craft-${viewportId}-title-world.png`, sha256Hex: HASH(base + 1), tick: 4, seed: 42, sceneId: "arena" },
    ].filter((f) => !(overrides?.omitRole?.viewportId === viewportId && overrides.omitRole.role === f.role));
    const beforeFrame = { role: "before-hit" as const, path: `evidence/frames/ui-craft-${viewportId}-before-hit.png`, sha256Hex: HASH(base + 2), tick: 4, seed: 42, sceneId: "arena" };
    const playingFrames = [
      beforeFrame,
      ...(viewportId === "desktop" && policyVersion === UI_CRAFT_REPORT_VERSION
        ? [{ ...beforeFrame, role: "before-hit-no-timer" as const, path: `evidence/frames/ui-craft-${viewportId}-before-hit-no-timer.png`, sha256Hex: HASH(base + 5) }]
        : []),
      ...(overrides?.includeNoHintFrame === viewportId
        ? [{ ...beforeFrame, role: "before-hit-no-hint" as const, path: `evidence/frames/ui-craft-${viewportId}-before-hit-no-hint.png`, sha256Hex: HASH(base + 5) }]
        : []),
      { role: "hold" as const, path: `evidence/frames/ui-craft-${viewportId}-hold.png`, sha256Hex: HASH(base + 3), tick: 28, seed: 42, sceneId: "arena" },
      { role: "settled" as const, path: `evidence/frames/ui-craft-${viewportId}-settled.png`, sha256Hex: HASH(base + 4), tick: 45, seed: 42, sceneId: "arena" },
    ].filter((f) => !(overrides?.omitRole?.viewportId === viewportId && overrides.omitRole.role === f.role));
    const measurements =
      policyVersion === "ui-craft-v2"
        ? (overrides?.viewportMeasurements?.[viewportId] ?? makeDefaultV2Measurements(viewportId, beforeFrame)).filter(
            (m) => !(overrides?.omitMeasurement?.viewportId === viewportId && overrides.omitMeasurement.id === m.id),
          )
        : undefined;

    return [
      {
        viewportId,
        phase: "menu",
        status: "measured" as const,
        findings: [],
        frames: menuFrames,
      },
      {
        viewportId,
        phase: "playing",
        status: "measured" as const,
        findings: overrides?.viewportFindings?.[viewportId] ?? [],
        frames: playingFrames,
        ...(measurements ? { measurements } : {}),
      },
    ];
  });

  const digestField =
    overrides && "artifactDigestHex" in overrides
      ? overrides.artifactDigestHex !== undefined
        ? { artifactDigestHex: overrides.artifactDigestHex }
        : {}
      : { artifactDigestHex: DIGEST };

  return {
    policyVersion,
    profile: "fighting-ui-v1",
    status: overrides?.status ?? "measured",
    verdict: overrides?.verdict ?? "pass",
    ...digestField,
    viewports: reports,
    findings: overrides?.topFindings ?? [],
  };
}

function makeBaseEvidence(profile: PlaytestProfile, extra?: Partial<PlaytestEvidence>): PlaytestEvidence {
  return PlaytestEvidenceSchema.parse({
    evidenceId: "ev-proto-1",
    artifactDigestHex: DIGEST,
    testSuiteVersion: "2.0.0",
    seed: 42,
    startSceneId: "arena",
    gameplayMode: "action",
    hookDetected: true,
    smokePromotionAuthorized: false,
    verificationLevel: "gameplay_verified",
    promotable: true,
    environments: profile.viewports.map((vp) => ({
      browserName: "chromium",
      browserVersion: "136.0.0.0",
      gpuBackend: "angle-metal",
      renderMode: "hardware",
      webgl2Available: true,
      viewportId: vp.id,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    })),
    assertions: profile.viewports.map((vp) => ({
      id: "boot_no_errors",
      viewportId: vp.id,
      name: "boot_no_errors",
      mandatory: true,
      passed: true,
      screenshotPath: `evidence/${vp.id}-frame.png`,
    })),
    contactSheetPaths: profile.viewports.map((vp) => `evidence/${vp.id}-frame.png`),
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 120,
    createdAt: "2026-12-09T00:00:00.000Z",
    ...extra,
  });
}

it("observes independent scores for unlit stylized 3D while leaving missing and pending measurements null", () => {
  const proof = makeBaseEvidence(makeFightingProfile(["desktop", "mobile"]), {
    visualGateMode: "visual-review-v2", visualDeliveryStatus: "pending_visual_review",
    visualAssessment: {
      schemaVersion: 1, artifactDigestHex: DIGEST, rubricVersion: "visual-craft-v1",
      score0to100: 0, threshold0to100: 75, verdict: "needs_polish", blockingIssues: [],
      subscores: { heroSilhouette: 0, worldComposition: 0, lightingMaterials: 0, artCohesion: 0,
        motionEffects: 0, gameplayReadability: 0 },
      createdAt: "2026-12-09T00:00:00.000Z",
    },
    sceneAudit: { schemaVersion: 2, passed: true, probeDetected: true, defects: [], blockingDefectCodes: [],
      warningDefectCodes: [], viewports: [{ schemaVersion: 2, viewportId: "desktop", probeDetected: true, defects: [],
        activeLightCount: 0, environmentActive: false, shadowMapEnabled: false, activeShadowLightCount: 0,
        visibleShadowCasterCount: 0, visibleShadowReceiverCount: 0, unlitOpaqueWorldMeshRatio: 1,
        unlitOpaqueWorldTriangleRatio: 1, repeatedPrimitiveDressingInstances: 0, texturedWorldSurfaceCount: 0 }] },
  });
  const missing = { silhouette: null, motion: null, readability: null, overallScore: null, minCriticalScore: null };
  expect(observeVisualQuality(proof)).toMatchObject(missing);
  const verdict = VisualCriticVerdictSchema.parse({
    reviewVersion: 1, reviewerModelId: "independent", evidenceManifestHash: OTHER_DIGEST, artifactDigestHex: DIGEST,
    blindIsolationVerified: true, overallScore: 89, minCriticalScore: 82,
    dimensionScores: VisualCriticDimensionIdSchema.options.map((dimension, i) =>
      ({ dimension, score: [92, 90, 88, 91, 82, 91][i], rationale: "Observed in motion" })),
    confidence: 0.9, defects: [], unmetUserRequirements: [], decision: "visual_passed", reviewedAtIso: proof.createdAt,
  });
  expect(observeVisualQuality({ ...proof, visualCriticVerdict: verdict })).toMatchObject({
    silhouette: 90, motion: 82, readability: 91, overallScore: 89, minCriticalScore: 82,
  });
  expect(observeVisualQuality({ ...proof, visualCriticVerdict: { ...verdict, decision: "pending_visual_review" } })).toMatchObject(missing);
  expect(observeVisualQuality({ ...proof, visualCriticVerdict: { ...verdict, artifactDigestHex: OTHER_DIGEST } })).toMatchObject(missing);
  expect(isVisuallyDeliverable(proof)).toBe(false);
});

describe("protocol playtest uiCraft canonical helpers & promotion gate", () => {
  it("resolves canonical uiCraft from visualAssessment.uiCraft or top-level uiCraft with digest protection and backward compatibility", () => {
    const report = makeCompleteUiCraftReport(["desktop"]);
    const legacyNoDigest = makeCompleteUiCraftReport(["desktop"], { artifactDigestHex: undefined });
    const wrongDigest = makeCompleteUiCraftReport(["desktop"], { artifactDigestHex: OTHER_DIGEST });

    // Top-level only
    expect(resolveCanonicalUiCraftReport({ artifactDigestHex: DIGEST, uiCraft: report })).toEqual(report);

    // Nested visualAssessment.uiCraft only (legacy shape)
    expect(
      resolveCanonicalUiCraftReport({
        artifactDigestHex: DIGEST,
        visualAssessment: { artifactDigestHex: DIGEST, uiCraft: report },
      }),
    ).toEqual(report);

    // Backward-compatible legacy report omitting artifactDigestHex is accepted unless requireExplicitDigest=true
    expect(resolveCanonicalUiCraftReport({ artifactDigestHex: DIGEST, uiCraft: legacyNoDigest })).toEqual(legacyNoDigest);
    expect(
      resolveCanonicalUiCraftReport(
        { artifactDigestHex: DIGEST, uiCraft: legacyNoDigest },
        { requireExplicitDigest: true },
      ),
    ).toBeUndefined();

    // Wrong-artifact digest is rejected; falls back to valid top-level if only visualAssessment is mismatched
    expect(resolveCanonicalUiCraftReport({ artifactDigestHex: DIGEST, uiCraft: wrongDigest })).toBeUndefined();
    expect(
      resolveCanonicalUiCraftReport({
        artifactDigestHex: DIGEST,
        visualAssessment: { artifactDigestHex: OTHER_DIGEST, uiCraft: report },
        uiCraft: report,
      }),
    ).toEqual(report);
  });

  it("reads historical JSON and compares report copies using their persisted fields", () => {
    const legacy = makeCompleteUiCraftReport(["desktop"], { artifactDigestHex: undefined });
    const artifactDigestHex = DIGEST;
    const nested = { ...legacy, noticeZh: undefined };
    expect(resolveCanonicalUiCraftReport({
      artifactDigestHex,
      uiCraft: legacy,
      visualAssessment: { artifactDigestHex, uiCraft: nested },
    })).toBe(nested);

    const historical = makeBaseEvidence(makeFightingProfile(["desktop"]), { uiCraft: legacy });
    const parsed = PlaytestEvidenceSchema.parse(JSON.parse(JSON.stringify(historical)));
    expect(parsed.uiLayoutAudit).toBeUndefined();
    expect(resolveCanonicalUiCraftReport(parsed)).toEqual(legacy);

    expect(resolveCanonicalUiCraftReport({
      artifactDigestHex,
      uiCraft: legacy,
      visualAssessment: { artifactDigestHex, uiCraft: { ...legacy, verdict: "fix_first" } },
    })).toBeNull();
  });

  it("requires distinct frame paths for each required fighting UI Craft role", () => {
    const report = makeCompleteUiCraftReport(["desktop"]);
    const [title, world] = report.viewports[0]!.frames!;
    world!.path = title!.path;
    expect(hasCompleteFightingUiCraftFrames(report, ["desktop"], { seed: 42, startSceneId: "arena" })).toBe(false);
  });

  it("deduplicates findings across top-level and per-viewport uiCraft reports", () => {
    const sharedFinding: UiCraftFinding = {
      code: "GAME_CONTROL_EMOJI",
      severity: "blocking",
      confidence: "confirmed",
      viewportId: "mobile",
      phase: "playing",
      target: "btn-punch",
      message: "Emoji glyph detected on punch button",
      screenshotRef: "evidence/frames/ui-craft-mobile-hold.png",
      screenshotSha256Hex: HASH("c"),
    };
    const viewportOnlyFinding: UiCraftFinding = {
      code: "TITLE_FIGHTER_OCCLUSION",
      severity: "blocking",
      confidence: "confirmed",
      viewportId: "desktop",
      phase: "menu",
      target: "title-overlay",
      message: "Opaque title banner occludes fighter silhouette",
    };
    const report = makeCompleteUiCraftReport(["desktop", "mobile"], {
      verdict: "fix_first",
      topFindings: [sharedFinding],
      viewportFindings: {
        mobile: [sharedFinding],
        desktop: [viewportOnlyFinding],
      },
    });
    const collected = collectUiCraftFindings(report);
    expect(collected).toHaveLength(2);
    expect(collected.map((f) => f.code)).toEqual(["GAME_CONTROL_EMOJI", "TITLE_FIGHTER_OCCLUSION"]);
  });

  it("validates 3-viewport fighting-ui-v1 completeness, rejects missing frames, viewport-only blocking findings, and split-brain conflicts", () => {
    const profile = makeFightingProfile(["desktop", "mobile", "mobile-landscape"]);
    const expected = {
      artifactDigestHex: DIGEST,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "arena",
    };

    const passingReport = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"]);
    expect(
      hasCompleteFightingUiCraftFrames(passingReport, ["desktop", "mobile", "mobile-landscape"], {
        seed: 42,
        startSceneId: "arena",
      }),
    ).toBe(true);

    const passingEv = makeBaseEvidence(profile, {
      uiCraft: passingReport,
      uiLayoutAudit: [
        {
          viewportId: "desktop",
          phase: "playing",
          screenshotRef: "evidence/frames/quality-desktop-action.png",
          dimensions: {
            geometryAndClipping: "passed",
            hitOcclusion: "passed",
            touchErgonomics: "passed",
            safeArea: "passed",
            canvasCredibility: "passed",
            contractDeclaration: "passed",
          },
        },
      ],
    });
    expect(evaluatePromotionGate(passingEv, profile, expected)).toEqual({ promotable: true, reasons: [] });

    // Missing mobile-landscape settled frame -> rejected
    const missingSettled = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
      omitRole: { viewportId: "mobile-landscape", role: "settled" },
    });
    expect(
      hasCompleteFightingUiCraftFrames(missingSettled, ["desktop", "mobile", "mobile-landscape"], {
        seed: 42,
        startSceneId: "arena",
      }),
    ).toBe(false);
    const missingGate = evaluatePromotionGate(makeBaseEvidence(profile, { uiCraft: missingSettled }), profile, expected);
    expect(missingGate.promotable).toBe(false);
    expect(missingGate.reasons.some((r) => r.includes("游戏界面未核验"))).toBe(true);

    // Blocking finding placed ONLY inside viewports[].findings still fails gate with finding code
    const vpOnlyFindingReport = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
      verdict: "pass",
      viewportFindings: {
        "mobile-landscape": [
          {
            code: "FIGHTER_HUD_RESPONSE_MISSING",
            severity: "blocking",
            confidence: "confirmed",
            viewportId: "mobile-landscape",
            phase: "playing",
            target: "p2-hp-bar",
            message: "No delayed damage trail detected on defender HP bar",
          },
        ],
      },
    });
    const vpFindingGate = evaluatePromotionGate(
      makeBaseEvidence(profile, { uiCraft: vpOnlyFindingReport }),
      profile,
      expected,
    );
    expect(vpFindingGate.promotable).toBe(false);
    expect(vpFindingGate.reasons.some((r) => r.includes("FIGHTER_HUD_RESPONSE_MISSING"))).toBe(true);

    // Conflicting top-level uiCraft vs visualAssessment.uiCraft -> rejected
    const conflictingEv = makeBaseEvidence(profile, {
      uiCraft: passingReport,
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: DIGEST,
        rubricVersion: "visual-craft-v1",
        score0to100: 90,
        threshold0to100: 75,
        verdict: "ship",
        subscores: {
          heroSilhouette: 90,
          worldComposition: 90,
          lightingMaterials: 90,
          artCohesion: 90,
          motionEffects: 90,
          gameplayReadability: 90,
        },
        blockingIssues: [],
        uiCraft: makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
          verdict: "fix_first",
        }),
        createdAt: "2026-12-09T00:00:00.000Z",
      },
    });
    const conflictGate = evaluatePromotionGate(conflictingEv, profile, expected);
    expect(conflictGate.promotable).toBe(false);
    expect(conflictGate.reasons.some((r) => r.includes("conflicting top-level uiCraft"))).toBe(true);
  });

  it("enforces ui-craft-v2 measurements for fresh promotion, reads legacy ui-craft-v1 reports backward-compatibly, and forbids fast-smoke promotion on strict profiles", () => {
    const profile = makeFightingProfile(["desktop", "mobile", "mobile-landscape"]);
    const expected = {
      artifactDigestHex: DIGEST,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "arena",
    };

    // 1. Historical ui-craft-v1 report remains readable via schema & canonical helper,
    //    but fresh promotion on fighting-ui-v1 REJECTS ui-craft-v1 (forces rerun for ui-craft-v2).
    const legacyV1 = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
      policyVersion: "ui-craft-v1",
    });
    const legacyEv = makeBaseEvidence(profile, { uiCraft: legacyV1 });
    expect(resolveCanonicalUiCraftReport(legacyEv)).toEqual(legacyV1);
    const v1Gate = evaluatePromotionGate(legacyEv, profile, expected);
    expect(v1Gate.promotable).toBe(false);
    expect(v1Gate.reasons.some((r) => r.includes("ui-craft-v2"))).toBe(true);

    // 2. Missing any required v2 measurement -> rejected
    for (const omit of [
      { viewportId: "desktop" as const, id: "desktop_round_timer_center" as const },
      { viewportId: "mobile" as const, id: "mobile_portrait_fighter_height" as const },
      { viewportId: "mobile" as const, id: "first_action_hint_non_overlap" as const },
      { viewportId: "mobile-landscape" as const, id: "first_action_hint_non_overlap" as const },
    ]) {
      const missingM = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
        omitMeasurement: omit,
      });
      const gate = evaluatePromotionGate(makeBaseEvidence(profile, { uiCraft: missingM }), profile, expected);
      expect(gate.promotable, `omit ${omit.viewportId}:${omit.id}`).toBe(false);
    }

    // 3. Measurement bound to wrong tick or below threshold fails even if verdict claims "pass"
    const spoofedSmallPortrait = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
      viewportMeasurements: {
        mobile: [
          {
            id: "mobile_portrait_fighter_height",
            status: "pass",
            actorId: "hero",
            measuredValue: 0.14,
            threshold: 0.2,
            tick: 4,
            screenshotRef: "evidence/frames/ui-craft-mobile-before-hit.png",
            screenshotSha256Hex: HASH(8),
          },
          {
            id: "first_action_hint_non_overlap",
            status: "pass",
            measuredValue: 0,
            threshold: 0,
            tick: 4,
            screenshotRef: "evidence/frames/ui-craft-mobile-before-hit.png",
            screenshotSha256Hex: HASH(8),
          },
        ],
      },
    });
    expect(evaluatePromotionGate(makeBaseEvidence(profile, { uiCraft: spoofedSmallPortrait }), profile, expected).promotable).toBe(false);

    // 4. Optional same-tick before-hit-no-hint frame is accepted when matching tick/seed/scene & unique path
    const withNoHint = makeCompleteUiCraftReport(["desktop", "mobile", "mobile-landscape"], {
      includeNoHintFrame: "mobile",
    });
    expect(evaluatePromotionGate(makeBaseEvidence(profile, { uiCraft: withNoHint }), profile, expected)).toEqual({
      promotable: true,
      reasons: [],
    });
    const invalidReports: Array<(report: UiCraftReport) => void> = [
      (report) => { report.viewports[1]!.frames = report.viewports[1]!.frames!.filter((f) => f.role !== "before-hit-no-timer"); },
      (report) => { report.viewports[1]!.measurements![0]!.threshold = 128; },
      (report) => { report.viewports[3]!.measurements![1]!.measuredValue = 5; },
      (report) => { report.viewports[3]!.frames!.find((f) => f.role === "before-hit")!.tick++; },
    ];
    for (const invalidate of invalidReports) {
      const corrupt = structuredClone(withNoHint);
      invalidate(corrupt);
      expect(evaluatePromotionGate(makeBaseEvidence(profile, { uiCraft: corrupt }), profile, expected).promotable).toBe(false);
    }

    // 5. Fast-smoke promotion is STRICTLY FORBIDDEN on fighting-ui-v1 profiles even when allowFastTrackSmoke=true
    const smokeEv = PlaytestEvidenceSchema.parse({
      evidenceId: "ev-smoke-strict",
      artifactDigestHex: DIGEST,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "arena",
      gameplayMode: "action",
      hookDetected: true,
      smokePromotionAuthorized: true,
      verificationLevel: "boot_smoke_only",
      verificationTrack: "fast_tweak",
      promotable: true,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: "desktop",
          viewportWidth: 1280,
          viewportHeight: 720,
        },
      ],
      assertions: [
        { id: "boot_no_errors", viewportId: "desktop", name: "boot_no_errors", mandatory: true, passed: true, screenshotPath: "evidence/desktop-smoke.png" },
        { id: "fast_smoke_render", viewportId: "desktop", name: "fast_smoke_render", mandatory: true, passed: true, screenshotPath: "evidence/desktop-smoke.png", screenshotSha256Hex: HASH("d") },
      ],
      contactSheetPaths: ["evidence/desktop-smoke.png"],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 40,
      createdAt: "2026-12-09T00:00:00.000Z",
    });
    const smokeGate = evaluatePromotionGate(smokeEv, profile, {
      ...expected,
      allowFastTrackSmoke: true,
    });
    expect(smokeGate.promotable).toBe(false);
    expect(smokeGate.reasons.some((r) => /boot_smoke_only is forbidden for strict fighting-ui-v1/.test(r))).toBe(true);

    // 6. Chinese failure diagnosis maps the 3 new redline codes cleanly
    const diag = formatPlaytestFailureDiagnosisZh({
      stage: "playtest",
      reasons: [
        "ROUND_TIMER_OFF_CENTER",
        "PORTRAIT_FIGHTER_TOO_SMALL",
        "FIRST_ACTION_HINT_OVERLAPS_FOCUS",
      ],
    });
    expect(diag.itemsZh.every((line) => line.startsWith("游戏界面待调整："))).toBe(true);
  });

  it("enforces DESKTOP_TOUCH_CONTROLS_LEAKED, unwaivable shell frame/render error codes, terminalPlaytest (finite/endless), and requiresFourWheelRotation promotion gates", () => {
    // 1. DESKTOP_TOUCH_CONTROLS_LEAKED schema & Chinese diagnosis
    expect(UiAuditIssueCodeSchema.parse("DESKTOP_TOUCH_CONTROLS_LEAKED")).toBe("DESKTOP_TOUCH_CONTROLS_LEAKED");
    const touchDiag = formatPlaytestFailureDiagnosisZh({
      stage: "playtest",
      reasons: ["DESKTOP_TOUCH_CONTROLS_LEAKED: visible virtual touch bar on desktop"],
    });
    expect(touchDiag.itemsZh.some((line) => line.includes("触控"))).toBe(true);

    // 2. Shell frame/render error codes are strictly unwaivable even against broad wildcard patterns
    expect(UNWAIVABLE_SHELL_ERROR_CODES).toContain("PM_SHELL_FRAME_ERROR");
    expect(UNWAIVABLE_SHELL_ERROR_CODES).toContain("PM_SHELL_RENDER_ERROR");
    expect(isConsoleErrorWaived("[PM_SHELL_FRAME_ERROR] TypeError: ctx.setResult is not a function", [".*", "PM_SHELL_FRAME_ERROR"])).toBe(false);
    expect(isConsoleErrorWaived("[PM_SHELL_RENDER_ERROR] WebGL context lost", [".*", "PM_SHELL_RENDER_ERROR"])).toBe(false);
    expect(isConsoleErrorWaived("harmless deprecation notice", ["deprecation"])).toBe(true);

    // 3. TerminalPlaytestSchema & PlaytestProfileSchema parse finite & endless terminalPlaytest
    const finiteTerminal = TerminalPlaytestSchema.parse({
      kind: "finite",
      outcomes: [
        {
          outcome: "cleared",
          action: "Hold throttle across the checkered finish line",
          expected: "Cross finish line into cleared outcome dialog and restart cleanly",
          metric: { name: "laps", equals: 1 },
          desktop: [{ type: "key", code: "KeyW", holdMs: 800 }],
          mobile: [{ type: "tap", at: { target: "touch-gas" }, holdMs: 800 }],
        },
      ],
    });
    expect(finiteTerminal.kind).toBe("finite");

    const endlessTerminal = TerminalPlaytestSchema.parse({
      kind: "endless",
      reason: "Endless score survival mode",
    });
    expect(endlessTerminal.kind).toBe("endless");

    const finiteProfile: PlaytestProfile = {
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "street-racer-3d",
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 10_000,
      requiresWebGL: true,
      requiresPressMakeHook: true,
      mandatoryAssertions: ["boot_no_errors"],
      defaultSeed: 42,
      defaultSceneId: "circuit",
      enforceDesktopNoTouchControls: true,
      requiresFourWheelRotation: true,
      terminalPlaytest: finiteTerminal,
    };
    const expected = {
      artifactDigestHex: DIGEST,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "circuit",
    };

    // Old evidence missing terminalEvidence & wheelRotationEvidence MUST BE REJECTED!
    const oldEvidenceWithoutNewGates = makeBaseEvidence(finiteProfile, { startSceneId: "circuit" });
    const oldGate = evaluatePromotionGate(oldEvidenceWithoutNewGates, finiteProfile, expected);
    expect(oldGate.promotable).toBe(false);
    expect(oldGate.reasons.some((r) => r.includes("terminal_outcome_reachable") || r.includes("terminalEvidence"))).toBe(true);
    expect(oldGate.reasons.some((r) => r.includes("vehicle_wheel_rotation") || r.includes("wheelRotationEvidence"))).toBe(true);

    const makeValidTerminalRun = (viewportId: ViewportId) => ({
      viewportId,
      outcome: "cleared" as const,
      seed: 42,
      sceneId: "circuit",
      baselineTick: 12,
      idleComparedTicks: 62,
      transitionTick: 54,
      reachedPhase: "cleared" as const,
      visibleOutcomeDialogCount: 1,
      outcomeOwner: "shell" as const,
      outcomeRestartClickable: true,
      restartedCleanly: true,
      postRestartSeed: 42,
      postRestartTickAfterReset: 0,
      postRestartAdvancedTick: 18,
      postRestartReplay: {
        startTick: 18, inputTick: 20, endTick: 62, seed: 42, sceneId: "circuit", phase: "cleared" as const,
        inputs: viewportId === "desktop"
          ? [{ tick: 20, action: "key_down" as const, key: "KeyW" }]
          : [{ tick: 20, action: "pointer_tap" as const, xRatio: 0.8, yRatio: 0.9 }],
        metric: { name: "laps", before: 0, after: 1 }, newEvents: ["finish"],
      },
      beforeScreenshotPath: `evidence/${viewportId}-before.png`,
      beforeScreenshotSha256Hex: HASH(1),
      outcomeScreenshotPath: `evidence/${viewportId}-outcome.png`,
      outcomeScreenshotSha256Hex: HASH(2),
      postRestartScreenshotPath: `evidence/${viewportId}-restart.png`,
      postRestartScreenshotSha256Hex: HASH(3),
      consoleErrorCount: 0,
      pageErrorCount: 0,
      passed: true,
    });
    const makeValidWheelEv = (viewportId: ViewportId) => ({
      viewportId,
      wheelCount: 4,
      detectedRoles: ["fl", "fr", "rl", "rr"] as Array<"fl" | "fr" | "rl" | "rr">,
      usedFallbackOrAccentOnly: false,
      straightDisplacementMeters: 4.8,
      spinAngleDeltasRad: { fl: 2.4, fr: 2.4, rl: 2.4, rr: 2.4 },
      frontSteerDeflectionRad: 0.28,
      rearSteerDeflectionRad: 0.0,
      caliperMaxSpinDeltaRad: 0.0,
      caliperSteerFollowsFront: true,
      passed: true,
    });

    const fullPassingEv = makeBaseEvidence(finiteProfile, {
      startSceneId: "circuit",
      terminalPlaytest: finiteTerminal,
      contactSheetPaths: [
        ...finiteProfile.viewports.map((vp) => `evidence/${vp.id}-frame.png`),
        ...finiteProfile.viewports.flatMap((vp) => ["before", "outcome", "restart"].map((stage) => `evidence/${vp.id}-${stage}.png`)),
      ],
      assertions: [
        ...finiteProfile.viewports.map((vp) => ({
          id: "boot_no_errors",
          viewportId: vp.id,
          name: "boot_no_errors",
          mandatory: true,
          passed: true,
          screenshotPath: `evidence/${vp.id}-frame.png`,
        })),
        ...finiteProfile.viewports.map((vp) => ({
          id: "terminal_outcome_reachable",
          viewportId: vp.id,
          name: "terminal_outcome_reachable",
          mandatory: true,
          passed: true,
          screenshotPath: `evidence/${vp.id}-outcome.png`,
          screenshotSha256Hex: HASH(2),
        })),
        ...finiteProfile.viewports.map((vp) => ({
          id: "vehicle_wheel_rotation",
          viewportId: vp.id,
          name: "vehicle_wheel_rotation",
          mandatory: true,
          passed: true,
        })),
      ],
      terminalEvidence: [makeValidTerminalRun("desktop"), makeValidTerminalRun("mobile")],
      wheelRotationEvidence: [makeValidWheelEv("desktop"), makeValidWheelEv("mobile")],
    });
    expect(evaluatePromotionGate(fullPassingEv, finiteProfile, expected)).toEqual({ promotable: true, reasons: [] });
    const legacy = PlaytestEvidenceSchema.parse(fullPassingEv);
    delete legacy.terminalEvidence![0]!.postRestartReplay;
    expect(PlaytestEvidenceSchema.parse(legacy).promotable).toBe(true);
    for (const profile of [finiteProfile, { ...finiteProfile, terminalPlaytest: endlessTerminal }]) {
      const verdict = evaluatePromotionGate(legacy, profile, expected);
      expect(verdict.promotable).toBe(false);
      expect(verdict.reasons).toContain('Missing or invalid terminal outcome replay after restart for "cleared" on "desktop"');
    }

    const desktop = makeValidTerminalRun("desktop");
    const mobile = makeValidTerminalRun("mobile");
    for (const patch of [
      { seed: 43 }, { sceneId: "other" }, { phase: "failed" }, { startTick: 17 }, { inputTick: 17 },
      { endTick: 18 }, { inputs: [] }, { inputs: mobile.postRestartReplay.inputs },
      { inputs: [{ tick: 20, action: "key_down", key: "KeyX" }] },
      { inputs: [{ tick: 63, action: "key_down", key: "KeyW" }] },
      { metric: { name: "laps", before: 1, after: 1 } }, { metric: { name: "laps", before: 0, after: 0 } },
      { metric: { name: "other", before: 0, after: 1 } },
    ]) {
      const stale = PlaytestEvidenceSchema.parse({
        ...fullPassingEv,
        terminalEvidence: [{ ...desktop, postRestartReplay: { ...desktop.postRestartReplay, ...patch } }, mobile],
      });
      expect(evaluatePromotionGate(stale, finiteProfile, expected).promotable, JSON.stringify(patch)).toBe(false);
    }
    const shortIdle = { ...fullPassingEv, terminalEvidence: [{ ...desktop, idleComparedTicks: 54 }, mobile] };
    expect(evaluatePromotionGate(shortIdle, finiteProfile, expected).reasons).toContain(
      'Missing comparable idle control for terminal outcome on "desktop"');

    // A setup starts a fresh comparison window on each round. Only the longer delta is required.
    const prepared = PlaytestEvidenceSchema.parse(fullPassingEv);
    if (prepared.terminalPlaytest?.kind !== "finite") throw Error("Expected a finite fixture");
    const spec = prepared.terminalPlaytest.outcomes[0]!;
    delete spec.metric;
    spec.setup = { hookId: "near_finish" };
    const preparedProfile = { ...finiteProfile, terminalPlaytest: prepared.terminalPlaytest };
    for (const run of prepared.terminalEvidence!) {
      run.setupHookUsed = "near_finish";
      run.idleComparedTicks = 44;
      delete run.postRestartReplay!.metric;
    }
    expect(evaluatePromotionGate(prepared, preparedProfile, expected)).toEqual({ promotable: true, reasons: [] });
    prepared.terminalEvidence![1]!.idleComparedTicks = 43;
    expect(evaluatePromotionGate(prepared, preparedProfile, expected).reasons).toContain(
      'Missing comparable idle control for terminal outcome on "mobile"');
    prepared.terminalEvidence![1]!.idleComparedTicks = 44;
    prepared.terminalEvidence![1]!.postRestartReplay!.newEvents = [];
    expect(evaluatePromotionGate(prepared, preparedProfile, expected).reasons).toContain(
      'Missing terminal outcome metric or event change after restart on "mobile"');
    const repeatedFrame = {
      ...fullPassingEv,
      terminalEvidence: [
        { ...makeValidTerminalRun("desktop"), beforeScreenshotSha256Hex: HASH(2) },
        makeValidTerminalRun("mobile"),
      ],
    };
    expect(evaluatePromotionGate(repeatedFrame, finiteProfile, expected).reasons).toContain(
      'Terminal outcome screenshot repeats a playing frame on "desktop"',
    );

    // Duplicate outcome dialogs (2 visible popups) MUST FAIL gate even if passed=true was forged
    const dupDialogEv = makeBaseEvidence(finiteProfile, {
      ...fullPassingEv,
      terminalEvidence: [
        { ...makeValidTerminalRun("desktop"), visibleOutcomeDialogCount: 2 },
        makeValidTerminalRun("mobile"),
      ],
    });
    expect(evaluatePromotionGate(dupDialogEv, finiteProfile, expected).promotable).toBe(false);

    // Fallback/accent wheel rig MUST FAIL gate even if passed=true was forged
    const fallbackWheelEv = makeBaseEvidence(finiteProfile, {
      ...fullPassingEv,
      wheelRotationEvidence: [
        { ...makeValidWheelEv("desktop"), usedFallbackOrAccentOnly: true },
        makeValidWheelEv("mobile"),
      ],
    });
    expect(evaluatePromotionGate(fallbackWheelEv, finiteProfile, expected).promotable).toBe(false);

    const staleOrIncomplete = {
      ...fullPassingEv,
      terminalEvidence: [
        { ...makeValidTerminalRun("desktop"), idleComparedTicks: 1, restartedCleanly: false },
        makeValidTerminalRun("mobile"),
      ],
      wheelRotationEvidence: [makeValidWheelEv("desktop")],
    };
    const incomplete = evaluatePromotionGate(staleOrIncomplete, finiteProfile, expected);
    expect(incomplete.reasons).toEqual(expect.arrayContaining([
      expect.stringContaining("idle control"),
      expect.stringContaining("restart did not cleanly reset"),
      expect.stringContaining('Four-wheel rotation gate failed on "mobile"'),
    ]));

    // Endless profile without requiresFourWheelRotation does NOT require terminalEvidence
    const endlessProfile: PlaytestProfile = {
      ...finiteProfile,
      requiresFourWheelRotation: false,
      terminalPlaytest: { kind: "endless", reason: "Infinite track runner" },
    };
    expect(
      evaluatePromotionGate(makeBaseEvidence(endlessProfile, { startSceneId: "circuit" }), endlessProfile, expected),
    ).toEqual({ promotable: true, reasons: [] });

    // Fast-smoke is strictly forbidden when terminalPlaytest.mode === "finite"
    const smokeOnFinite = makeBaseEvidence(finiteProfile, {
      startSceneId: "circuit",
      verificationLevel: "boot_smoke_only",
      verificationTrack: "fast_tweak",
      smokePromotionAuthorized: true,
      environments: [fullPassingEv.environments[0]!],
      assertions: [
        { id: "boot_no_errors", viewportId: "desktop", name: "boot_no_errors", mandatory: true, passed: true, screenshotPath: "evidence/desktop-smoke.png" },
        { id: "fast_smoke_render", viewportId: "desktop", name: "fast_smoke_render", mandatory: true, passed: true, screenshotPath: "evidence/desktop-smoke.png", screenshotSha256Hex: HASH("e") },
      ],
      contactSheetPaths: ["evidence/desktop-smoke.png"],
    });
    const smokeFiniteGate = evaluatePromotionGate(smokeOnFinite, finiteProfile, {
      ...expected,
      allowFastTrackSmoke: true,
    });
    expect(smokeFiniteGate.promotable).toBe(false);
    expect(smokeFiniteGate.reasons.some((r) => /boot_smoke_only is forbidden/.test(r))).toBe(true);
  });

  it("isolates visual-review-v2 formal visual delivery from legacy-proxy ship verdicts while preserving legacy archive compatibility", () => {
    const legacyProfile: PlaytestProfile = {
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "street-racer-3d",
      lookPreset: "standard-pbr",
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 10_000,
      requiresWebGL: true,
      requiresPressMakeHook: true,
      mandatoryAssertions: ["boot_no_errors"],
      defaultSeed: 42,
      defaultSceneId: "main",
    };

    const proxyPerfectVisualAssessment = {
      schemaVersion: 1 as const,
      artifactDigestHex: DIGEST,
      rubricVersion: "visual-craft-v2",
      score0to100: 100,
      threshold0to100: 75,
      verdict: "ship" as const,
      subscores: {
        heroSilhouette: 100,
        worldComposition: 100,
        lightingMaterials: 100,
        artCohesion: 100,
        motionEffects: 100,
        gameplayReadability: 100,
      },
      blockingIssues: [],
      createdAt: "2026-12-13T00:00:00.000Z",
    };

    // 1. Legacy archive omitting visualGateMode defaults to "legacy-proxy" and preserves historical pass behavior.
    const legacyArchiveEv = makeBaseEvidence(legacyProfile, {
      startSceneId: "main",
      visualAssessment: proxyPerfectVisualAssessment,
    });
    expect(resolveVisualGateMode(legacyArchiveEv, legacyProfile)).toBe("legacy-proxy");
    expect(resolvePlayabilityStatus(legacyArchiveEv)).toBe("verified");
    expect(resolveVisualDeliveryStatus(legacyArchiveEv, legacyProfile)).toBe("legacy_proxy_only");
    expect(isVisuallyDeliverable(legacyArchiveEv, legacyProfile)).toBe(true);

    // 2. Under visual-review-v2, a 100/100 proxy "ship" verdict NEVER auto-grants formal visual delivery!
    const v2Profile: PlaytestProfile = {
      ...legacyProfile,
      visualGateMode: "visual-review-v2",
      sceneAuditPolicy: { lighting: "daylight", setting: "land" },
    };
    const v2Manifest = {
      schemaVersion: 2 as const,
      artifactDigestHex: DIGEST,
      seed: 42,
      backend: "webgl2" as const,
      viewport: { id: "desktop" as const, width: 1280, height: 720 },
      exposure: 1.0,
      qualityTier: "high-desktop",
      frames: [
        {
          id: "desktop-clean-t46",
          kind: "clean_frame" as const,
          tick: 46,
          timestampMs: 766,
          relPath: "evidence/frames/desktop-clean-t46.png",
          sha256Hex: HASH("f"),
        },
      ],
    };

    const v2PendingEv = makeBaseEvidence(v2Profile, {
      startSceneId: "main",
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualDeliveryStatus: "pending_visual_review",
      visualReviewEvidence: v2Manifest,
      visualAssessment: proxyPerfectVisualAssessment,
      // High box coverage & primitive count are diagnostic only under visual-review-v2!
      sceneAudit: {
        schemaVersion: 2,
        probeDetected: true,
        viewports: [
          {
            schemaVersion: 2,
            viewportId: "desktop",
            probeDetected: true,
            shadowMapEnabled: false,
            activeShadowLightCount: 0,
            visibleShadowCasterCount: 0,
            visibleShadowReceiverCount: 0,
            unlitOpaqueWorldMeshRatio: 0.5,
            unlitOpaqueWorldTriangleRatio: 0.5,
            repeatedPrimitiveDressingInstances: 64,
            texturedWorldSurfaceCount: 0,
            foregroundBoxScreenCoverage: 0.85,
            focalGeometry: "plain-box",
            heroClipped: false,
            heroSafeAreaClipped: false,
            heroOcclusionRatio: 0.1,
            defects: [],
          },
        ],
        blockingDefectCodes: [],
        warningDefectCodes: [],
        defects: [],
        passed: true,
      },
    });
    const expected = {
      artifactDigestHex: DIGEST,
      testSuiteVersion: "2.0.0",
      seed: 42,
      startSceneId: "main",
    };

    // Playable preview succeeds despite diagnostic box/primitive telemetry,
    // while formal visual delivery is strictly blocked until visualDeliveryStatus === "visual_passed"!
    expect(evaluatePromotionGate(v2PendingEv, v2Profile, expected)).toEqual({ promotable: true, reasons: [] });
    expect(isVisuallyDeliverable(v2PendingEv, v2Profile)).toBe(false);
    const formalDeliveryBlocked = evaluatePromotionGate(v2PendingEv, v2Profile, {
      ...expected,
      requireVisualDelivery: true,
    });
    expect(formalDeliveryBlocked.promotable).toBe(false);
    expect(formalDeliveryBlocked.reasons.join(" ")).toContain('visualDeliveryStatus="visual_passed"');

    // Even explicit legacy_proxy_only with 100/100 proxy ship is rejected under visual-review-v2.
    const v2ProxyOnlyEv = makeBaseEvidence(v2Profile, {
      ...v2PendingEv,
      visualDeliveryStatus: "legacy_proxy_only",
    });
    expect(isVisuallyDeliverable(v2ProxyOnlyEv, v2Profile)).toBe(false);

    // A legacy single-viewport pass remains readable but cannot sign a dual-view release.
    const desktopOnly = { ...v2PendingEv, visualDeliveryStatus: "visual_passed" as const };
    const missing = evaluatePromotionGate(desktopOnly, v2Profile, { ...expected, requireVisualDelivery: true });
    expect(missing.promotable).toBe(false);
    expect(missing.reasons).toContain("Incomplete visual review frames for mobile");
    const visualReviewManifests = v2Profile.viewports.map(({ id, width, height }) => ({
      ...v2Manifest, viewport: { id, width, height },
      frames: (["clean_frame", "hud_frame", "burst_frame"] as const).map((kind, index) => ({
        ...v2Manifest.frames[0]!, kind, id: id + "-" + kind,
        cameraLabel: ["gameplay-action", "hud-action", "turn"][index]!,
        relPath: "evidence/frames/" + id + "-" + kind + ".png",
      })),
    }));
    // Complete frames alone permit distribution, never formal visual certification.
    const barePass = makeBaseEvidence(v2Profile, {
      ...v2PendingEv,
      visualReviewEvidence: visualReviewManifests[0]!,
      visualReviewManifests,
      visualDeliveryStatus: "visual_passed",
    });
    expect(resolveVisualDeliveryStatus(barePass, v2Profile)).toBe("pending_visual_review");
    expect(isVisuallyDeliverable(barePass, v2Profile)).toBe(false);
    expect(evaluatePromotionGate(barePass, v2Profile, { ...expected, requireVisualDelivery: true }).promotable).toBe(false);
    const v2PassedEv = makeBaseEvidence(v2Profile, {
      ...barePass,
      visualCriticVerdict: VisualCriticVerdictSchema.parse({
        reviewVersion: 1, reviewerModelId: "independent", evidenceManifestHash: OTHER_DIGEST, artifactDigestHex: DIGEST,
        blindIsolationVerified: true, overallScore: 86, minCriticalScore: 86,
        dimensionScores: VisualCriticDimensionIdSchema.options.map(dimension =>
          ({ dimension, score: 86, rationale: "Observed in motion" })),
        confidence: 0.9, defects: [], unmetUserRequirements: [], decision: "visual_passed", reviewedAtIso: barePass.createdAt,
      }),
    });
    expect(isVisuallyDeliverable(v2PassedEv, v2Profile)).toBe(true);
    expect(
      evaluatePromotionGate(v2PassedEv, v2Profile, { ...expected, requireVisualDelivery: true }),
    ).toEqual({ promotable: true, reasons: [] });

    // The same independent pass cannot override a measured card defect. Draft play stays available.
    const cardFrame = {
      role: "card" as const, path: "frames/ui-craft-desktop-card-upgrade-30.png",
      seed: expected.seed, sceneId: expected.startSceneId, tick: 30, sha256Hex: HASH(3),
    };
    const cardFinding: UiCraftFinding = {
      code: "IN_GAME_SAAS_CARD_SLOP", viewportId: "desktop", phase: "upgrade", target: "upgrade",
      severity: "blocking", confidence: "confirmed", message: "Stable flat badge and wireframe card",
      tick: cardFrame.tick, screenshotRef: cardFrame.path, screenshotSha256Hex: cardFrame.sha256Hex,
    };
    const cardReport: UiCraftReport = {
      policyVersion: UI_CRAFT_REPORT_VERSION, profile: "advisory", artifactDigestHex: DIGEST, status: "measured",
      verdict: "advisory", findings: [cardFinding],
      viewports: [{ viewportId: "desktop", phase: "upgrade", status: "measured", frames: [cardFrame], findings: [cardFinding] }],
    };
    const painted: UiCraftReport = { ...cardReport, findings: [], viewports: [] };
    const withCards = (uiCraft: UiCraftReport, nested = uiCraft) => ({
      ...v2PassedEv, uiCraft, visualAssessment: { ...v2PassedEv.visualAssessment!, uiCraft: nested },
    });
    const blocked = PlaytestEvidenceSchema.parse(withCards(cardReport));
    expect(resolveVisualDeliveryStatus(blocked)).toBe("visual_needs_refinement");
    expect(isVisuallyDeliverable(blocked, v2Profile)).toBe(false);
    expect(evaluatePromotionGate(blocked, v2Profile, { ...expected, requireVisualDelivery: true }).promotable).toBe(false);
    expect(evaluatePromotionGate(blocked, v2Profile, expected)).toEqual({ promotable: true, reasons: [] });
    expect(resolvePlayabilityStatus(blocked)).toBe("verified");
    expect(resolveVisualDeliveryStatus(withCards(cardReport, painted))).toBe("visual_needs_refinement");
    expect(resolveVisualDeliveryStatus(withCards(painted, cardReport))).toBe("visual_needs_refinement");
    expect(isVisuallyDeliverable(withCards(painted), v2Profile)).toBe(true);
    expect(isVisuallyDeliverable(withCards({ ...cardReport, artifactDigestHex: OTHER_DIGEST }), v2Profile)).toBe(true);
    for (const mismatch of [
      { tick: 31 }, { seed: expected.seed + 1 }, { path: "frames/unrelated.png" }, { sha256Hex: HASH(5) }, { role: "before-hit" as const },
    ]) {
      const report = { ...cardReport, viewports: [{ ...cardReport.viewports[0]!, frames: [{ ...cardFrame, ...mismatch }] }] };
      expect(isVisuallyDeliverable(withCards(report), v2Profile)).toBe(true);
    }
    const advice = { ...cardFinding, confidence: "probable" as const, severity: "advisory" as const };
    expect(isVisuallyDeliverable(withCards({
      ...cardReport, findings: [advice], viewports: [{ ...cardReport.viewports[0]!, findings: [advice] }],
    }), v2Profile)).toBe(true);

    // Hard technical defect (camera clipping / HUD safe-area clip) STILL blocks even in visual-review-v2!
    const v2HardDefectEv = makeBaseEvidence(v2Profile, {
      ...v2PassedEv,
      sceneAudit: {
        ...v2PassedEv.sceneAudit!,
        viewports: [
          {
            ...v2PassedEv.sceneAudit!.viewports[0]!,
            heroClipped: true,
          },
        ],
      },
    });
    const hardBlocked = evaluatePromotionGate(v2HardDefectEv, v2Profile, expected);
    expect(hardBlocked.promotable).toBe(false);
    expect(hardBlocked.reasons.some((r) => r.includes("HERO_FRAMING_OFF"))).toBe(true);

    // 3. Matrix: requireVisualReviewFrames (creator ship gate) vs requireVisualDelivery (formal visual gate)
    const score77Verdict = {
      reviewVersion: 1 as const,
      artifactDigestHex: DIGEST,
      evidenceManifestHash: HASH("c"),
      reviewerModelId: "gemini-2.5-pro",
      blindIsolationVerified: true,
      dimensionScores: [
        { dimension: "composition_spatial_depth" as const, score: 78, rationale: "Solid layout." },
        { dimension: "geometry_proportion" as const, score: 77, rationale: "Readable silhouettes." },
        { dimension: "lighting_pbr_reflections" as const, score: 75, rationale: "Needs stronger highlights." },
        { dimension: "atmosphere_color_cohesion" as const, score: 77, rationale: "Cohesive palette." },
        { dimension: "motion_camera_craft" as const, score: 78, rationale: "Smooth follow cam." },
        { dimension: "gameplay_readability" as const, score: 77, rationale: "Clear cues." },
      ],
      overallScore: 77,
      minCriticalScore: 75,
      defects: [],
      unmetUserRequirements: [],
      confidence: 0.9,
      decision: "needs_targeted_refinement" as const,
      reviewedAtIso: "2026-12-14T00:00:00.000Z",
    };

    const dualPendingEv = makeBaseEvidence(v2Profile, {
      ...v2PendingEv,
      visualReviewEvidence: visualReviewManifests[0]!,
      visualReviewManifests,
      visualDeliveryStatus: "pending_visual_review",
    });
    const dual77Ev = makeBaseEvidence(v2Profile, {
      ...dualPendingEv,
      visualDeliveryStatus: "visual_needs_refinement",
      visualCriticVerdict: score77Verdict,
    });

    // Complete dual-viewport frames pass requireVisualReviewFrames even when pending or 77-score,
    // while formal visual delivery (requireVisualDelivery: true) still blocks both!
    expect(
      evaluatePromotionGate(dualPendingEv, v2Profile, { ...expected, requireVisualReviewFrames: true }),
    ).toEqual({ promotable: true, reasons: [] });
    expect(
      evaluatePromotionGate(dual77Ev, v2Profile, { ...expected, requireVisualReviewFrames: true }),
    ).toEqual({ promotable: true, reasons: [] });
    expect(
      evaluatePromotionGate(dualPendingEv, v2Profile, { ...expected, requireVisualDelivery: true }).promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(dual77Ev, v2Profile, { ...expected, requireVisualDelivery: true }).promotable,
    ).toBe(false);

    // Missing mobile viewport manifest blocks BOTH requireVisualReviewFrames and requireVisualDelivery
    const missingMobilePending = { ...v2PendingEv };
    const missingMobileFramesGate = evaluatePromotionGate(missingMobilePending, v2Profile, {
      ...expected,
      requireVisualReviewFrames: true,
    });
    expect(missingMobileFramesGate.promotable).toBe(false);
    expect(missingMobileFramesGate.reasons).toContain("Incomplete visual review frames for mobile");
    expect(
      evaluatePromotionGate(missingMobilePending, v2Profile, { ...expected, requireVisualDelivery: true })
        .reasons,
    ).toContain("Incomplete visual review frames for mobile");

    // Wrong seed in viewport manifest (both schema-inconsistent and mismatched expected seed) blocks BOTH modes
    const wrongSeedManifests = visualReviewManifests.map((m, idx) =>
      idx === 1 ? { ...m, seed: 999 } : m,
    );
    const inconsistentSeedEv: PlaytestEvidence = {
      ...dual77Ev,
      visualReviewManifests: wrongSeedManifests,
    };
    expect(
      evaluatePromotionGate(inconsistentSeedEv, v2Profile, { ...expected, requireVisualReviewFrames: true })
        .promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(inconsistentSeedEv, v2Profile, { ...expected, requireVisualDelivery: true })
        .promotable,
    ).toBe(false);

    const wrongSeedManifestsAll = visualReviewManifests.map((m) => ({ ...m, seed: 999 }));
    const wrongSeedEv = makeBaseEvidence(v2Profile, {
      ...dual77Ev,
      seed: 999,
      visualReviewEvidence: wrongSeedManifestsAll[0]!,
      visualReviewManifests: wrongSeedManifestsAll,
    });
    expect(
      evaluatePromotionGate(wrongSeedEv, v2Profile, { ...expected, requireVisualReviewFrames: true }).reasons,
    ).toContain("Incomplete visual review frames for mobile");
    expect(
      evaluatePromotionGate(wrongSeedEv, v2Profile, { ...expected, requireVisualDelivery: true }).reasons,
    ).toContain("Incomplete visual review frames for mobile");

    // WebGPU same-frame anomaly blocks BOTH modes
    const webgpuBadEv = makeBaseEvidence(v2Profile, {
      ...dual77Ev,
      environments: dual77Ev.environments.map((env) =>
        env.viewportId === "desktop"
          ? {
              ...env,
              gameplayCanvasBackend: "webgpu" as const,
              frameTiming: {
                source: "webgl-default-draw" as const,
                firstSceneFrameMs: 120,
                frameCount: 10,
                steadyIntervals: 9,
                steadyP50Ms: 16,
                steadyP95Ms: 18,
                steadyP99Ms: 20,
                over50ms: 0,
              },
            }
          : env,
      ),
    });
    expect(
      evaluatePromotionGate(webgpuBadEv, v2Profile, { ...expected, requireVisualReviewFrames: true }).reasons,
    ).toContain("Missing same-frame WebGPU scene evidence for desktop");
    expect(
      evaluatePromotionGate(webgpuBadEv, v2Profile, { ...expected, requireVisualDelivery: true }).reasons,
    ).toContain("Missing same-frame WebGPU scene evidence for desktop");

    // Hard technical defect & explicit playabilityStatus="failed" block BOTH modes
    expect(
      evaluatePromotionGate(v2HardDefectEv, v2Profile, { ...expected, requireVisualReviewFrames: true })
        .promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(v2HardDefectEv, v2Profile, { ...expected, requireVisualDelivery: true })
        .promotable,
    ).toBe(false);
    const playabilityFailedEv = makeBaseEvidence(v2Profile, {
      ...dual77Ev,
      playabilityStatus: "failed",
    });
    expect(
      evaluatePromotionGate(playabilityFailedEv, v2Profile, { ...expected, requireVisualReviewFrames: true })
        .promotable,
    ).toBe(false);
    expect(
      evaluatePromotionGate(playabilityFailedEv, v2Profile, { ...expected, requireVisualDelivery: true })
        .promotable,
    ).toBe(false);
  });

  it("wires visualCriticVerdict and gpuCapabilityProbe into resolveVisualDeliveryStatus strictly under visual-review-v2", () => {
    const v2Profile: PlaytestProfile = {
      engineId: "three-3d",
      skeletonId: "blank",
      archetypeId: "street-racer-3d",
      lookPreset: "standard-pbr",
      visualGateMode: "visual-review-v2",
      viewports: [
        { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
        { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
      ],
      bootTimeoutMs: 10_000,
      requiresWebGL: true,
      requiresPressMakeHook: true,
      mandatoryAssertions: ["boot_no_errors"],
      defaultSeed: 42,
      defaultSceneId: "main",
    };

    const passingVerdict = {
      reviewVersion: 1 as const,
      artifactDigestHex: DIGEST,
      evidenceManifestHash: HASH("e"),
      reviewerModelId: "gemini-2.5-pro",
      blindIsolationVerified: true,
      dimensionScores: [
        { dimension: "composition_spatial_depth" as const, score: 86, rationale: "Deep urban street perspective" },
        { dimension: "lighting_pbr_reflections" as const, score: 84, rationale: "Crisp wet surface reflections" },
        { dimension: "geometry_proportion" as const, score: 85, rationale: "Proportional geometry." },
        { dimension: "atmosphere_color_cohesion" as const, score: 85, rationale: "Balanced contrast." },
        { dimension: "motion_camera_craft" as const, score: 85, rationale: "Steady camera." },
        { dimension: "gameplay_readability" as const, score: 85, rationale: "Clear objective." },
      ],
      overallScore: 85,
      minCriticalScore: 84,
      defects: [],
      unmetUserRequirements: [],
      confidence: 0.93,
      decision: "visual_passed" as const,
      reviewedAtIso: "2026-12-14T00:00:00.000Z",
    };

    const gpuProbe = {
      isSecureContext: true,
      hasNavigatorGpu: true,
      adapterName: "Apple M3 Max",
      adapterInfoRedacted: false,
      isSoftwareFallback: false,
      confidence: "verified" as const,
      requestedBackend: "auto" as const,
      activeBackend: "webgpu" as const,
      firstFrameMs: 11.4,
      deviceLostCount: 0,
    };

    // Valid digest-matched passing critic verdict promotes visualDeliveryStatus to visual_passed even without explicit status
    const passedWithVerdict = makeBaseEvidence(v2Profile, {
      startSceneId: "main",
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualCriticVerdict: passingVerdict,
      gpuCapabilityProbe: gpuProbe,
    });
    expect(PlaytestEvidenceSchema.parse(passedWithVerdict).gpuCapabilityProbe?.activeBackend).toBe("webgpu");
    expect(resolveVisualDeliveryStatus(passedWithVerdict, v2Profile)).toBe("visual_passed");
    expect(isVisuallyDeliverable(passedWithVerdict, v2Profile)).toBe(true);

    // Mismatched artifactDigestHex MUST NEVER pass (even if explicit visualDeliveryStatus claims visual_passed)
    const mismatchedDigestEv = {
      ...passedWithVerdict,
      visualDeliveryStatus: "visual_passed" as const,
      visualCriticVerdict: { ...passingVerdict, artifactDigestHex: HASH("9") },
    };
    expect(PlaytestEvidenceSchema.safeParse(mismatchedDigestEv).success).toBe(false);
    expect(resolveVisualDeliveryStatus(mismatchedDigestEv, v2Profile)).not.toBe("visual_passed");
    expect(isVisuallyDeliverable(mismatchedDigestEv, v2Profile)).toBe(false);

    // blindIsolationVerified=false MUST NEVER pass
    const unblindEv = makeBaseEvidence(v2Profile, {
      startSceneId: "main",
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualDeliveryStatus: "visual_passed",
      visualCriticVerdict: { ...passingVerdict, blindIsolationVerified: false },
    });
    expect(resolveVisualDeliveryStatus(unblindEv, v2Profile)).toBe("visual_needs_refinement");
    expect(isVisuallyDeliverable(unblindEv, v2Profile)).toBe(false);

    // Low score or blocker defect MUST NEVER pass
    const lowScoreEv = makeBaseEvidence(v2Profile, {
      startSceneId: "main",
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualCriticVerdict: { ...passingVerdict, overallScore: 78 },
    });
    expect(resolveVisualDeliveryStatus(lowScoreEv, v2Profile)).toBe("visual_needs_refinement");
    expect(isVisuallyDeliverable(lowScoreEv, v2Profile)).toBe(false);

    const blockerEv = makeBaseEvidence(v2Profile, {
      startSceneId: "main",
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualCriticVerdict: {
        ...passingVerdict,
        defects: [
          {
            defectId: "blk-1",
            severity: "blocker",
            dimension: "lighting_pbr_reflections",
            frameIds: ["f1"],
            regionHint: "asphalt",
            observedProblem: "Flat reflection",
            targetSlotOrModule: "wet-road",
            reproducibleCheck: "check f1",
          },
        ],
      },
    });
    expect(resolveVisualDeliveryStatus(blockerEv, v2Profile)).toBe("visual_needs_refinement");
    expect(isVisuallyDeliverable(blockerEv, v2Profile)).toBe(false);

    // Legacy-proxy mode keeps Wave 1 behavior unchanged
    const legacyProfile: PlaytestProfile = { ...v2Profile, visualGateMode: "legacy-proxy" };
    const legacyEv = makeBaseEvidence(legacyProfile, {
      startSceneId: "main",
      visualCriticVerdict: passingVerdict,
    });
    expect(resolveVisualDeliveryStatus(legacyEv, legacyProfile)).toBe("not_captured");
  });
});

it("item339 keeps category probes mandatory for promotion even with successful boot assertions", () => {
  const profile = { ...makeFightingProfile(), requiresFourWheelRotation: true };
  const ev = makeBaseEvidence(profile);
  const decision = evaluatePromotionGate(ev, profile, { artifactDigestHex: DIGEST, testSuiteVersion: ev.testSuiteVersion, seed: 42, startSceneId: "arena" });
  expect(decision.promotable).toBe(false);
  expect(decision.reasons.join(" ")).toMatch(/wheel/i);
  expect(decision.reasons.join(" ")).toMatch(/UI.?Craft/i);
});
