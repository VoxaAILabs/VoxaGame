import { afterEach, describe, expect, it, vi } from "vitest";
import { VisualCriticVerdictSchema } from "@pressmake/protocol";
import {
  RevisionEvidenceCache,
  buildPlaytestPolishPrompt,
  summarizeRevisionEvidence,
} from "./evidence.js";
import { setActiveWorkbenchLocale } from "./i18n/runtime-locale.js";
import { resolveVerifyPillState } from "./stream-view.js";
import { revisionCheckLabel } from "./version-history/presentation.js";
import type { RevisionEvidenceResponse, WorkspaceMediaAssetPreview } from "./types.js";
import {
  clearBoundedMediaPreviewCache,
  getBoundedMediaPreviewCache,
  putBoundedMediaPreviewCache,
} from "./workshop/studio3d-stage.js";

function makeEvidencePayload(
  revision: number,
  frameDataUrl: string,
): RevisionEvidenceResponse {
  return {
    revision: { revision },
    evidence: { promotable: true, assertions: [] },
    frames: [{ name: `desktop-action-v${revision}.png`, dataUrl: frameDataUrl }],
  } as unknown as RevisionEvidenceResponse;
}

describe("Cut #4 Long-Session Memory Hygiene — RevisionEvidenceCache & Studio3D Media LRU Budgets", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a recently opened evidence entry and revokes a shared URL only after the last entry releases it", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const cache = new RevisionEvidenceCache(vi.fn(), 4096, 2);
    const shared = "blob:pressmake://workbench/shared-frame";
    await cache.load("session", 1, async () => makeEvidencePayload(1, shared));
    await cache.load("session", 2, async () => makeEvidencePayload(2, shared));
    expect(cache.get("session", 1)).toBeDefined();
    await cache.load("session", 3, async () => makeEvidencePayload(3, "data:image/png;base64,AAAA"));
    expect(cache.get("session", 2)).toBeUndefined();
    expect(cache.get("session", 1)).toBeDefined();
    expect(revoke).not.toHaveBeenCalled();
    cache.clear();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(shared);
  });

  it("Red-Team #5: enforces BOTH byte and entry budgets in RevisionEvidenceCache, evicts oldest cleanly, and revokes blob object URLs", async () => {
    const revokedUrls: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      revokedUrls.push(url);
    });

    try {
      const evictedBatches: Array<ReadonlyArray<{ sessionId: string; revision: number }>> = [];
      // Budget: 64 KiB max bytes, 4 max entries
      const cache = new RevisionEvidenceCache(
        (evicted) => evictedBatches.push(evicted),
        64 * 1024,
        4,
      );

      // Push 30 entries across multiple project switches -> entryCount MUST plateau strictly <= 4!
      for (let i = 1; i <= 30; i += 1) {
        const sessionId = `sess-${Math.ceil(i / 5)}`;
        const blobUrl = `blob:pressmake://workbench/evidence-${i}`;
        const payload = makeEvidencePayload(i, blobUrl);
        await cache.load(sessionId, i, async () => payload);
        expect(cache.entryCount).toBeLessThanOrEqual(4);
        expect(cache.currentBytes).toBeLessThanOrEqual(64 * 1024);
      }

      expect(cache.entryCount).toBe(4);
      // Oldest 26 entries were evicted and their blob URLs revoked!
      expect(cache.get("sess-1", 1)).toBeUndefined();
      expect(cache.get("sess-6", 27)).toBeDefined();
      expect(cache.get("sess-6", 30)).toBeDefined();
      expect(revokedUrls).toContain("blob:pressmake://workbench/evidence-1");
      expect(revokedUrls).toContain("blob:pressmake://workbench/evidence-26");
      expect(revokedUrls).not.toContain("blob:pressmake://workbench/evidence-30");
      expect(evictedBatches.flat()).toHaveLength(26);

      // Clear revokes remaining 4 blob URLs and resets counters to 0
      cache.clear();
      expect(cache.entryCount).toBe(0);
      expect(cache.currentBytes).toBe(0);
      expect(revokedUrls).toContain("blob:pressmake://workbench/evidence-30");

      // Byte-budget strict enforcement: push entries exceeding byte cap even when entryCount < maxEntries
      const byteEvicted: Array<{ sessionId: string; revision: number }> = [];
      const byteCapped = new RevisionEvidenceCache(
        (evicted) => byteEvicted.push(...evicted),
        5_000,
        20,
      );
      for (let rev = 1; rev <= 10; rev += 1) {
        const dataUrl = `data:image/png;base64,${"A".repeat(700)}`; // ~1.5 KB UTF-16 each
        await byteCapped.load("s-byte", rev, async () => makeEvidencePayload(rev, dataUrl));
        expect(byteCapped.currentBytes).toBeLessThanOrEqual(5_000);
      }
      expect(byteCapped.get("s-byte", 1)).toBeUndefined();
      expect(byteCapped.get("s-byte", 10)).toBeDefined();
      expect(byteEvicted.length).toBeGreaterThanOrEqual(7);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("Red-Team #5 (Studio3D): bounds mediaPreviewCache by byte and entry LRU caps, revokes evicted blob URLs, and skips oversized payloads", () => {
    const revoked: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      revoked.push(url);
    });

    try {
      const cache = new Map<string, WorkspaceMediaAssetPreview>();
      const makeMedia = (id: number, bytes: number, dataUrl?: string): WorkspaceMediaAssetPreview => ({
        path: `assets/models/m${id}.glb`,
        kind: "model3d",
        bytes,
        mimeType: "model/gltf-binary",
        dataUrl: dataUrl ?? `blob:pressmake://workbench/glb-${id}`,
      });

      // Insert 30 inspected 3D assets under a strict 10 KB / 5-entry budget
      for (let i = 1; i <= 30; i += 1) {
        const res = putBoundedMediaPreviewCache(cache, `k-${i}`, makeMedia(i, 1_500), {
          maxBytes: 10_000,
          maxEntries: 5,
        });
        expect(res.stored).toBe(true);
        expect(cache.size).toBeLessThanOrEqual(5);
        expect(res.totalBytes).toBeLessThanOrEqual(10_000);
        // Touch the latest item to verify LRU recency refresh works
        expect(getBoundedMediaPreviewCache(cache, `k-${i}`)).toBeDefined();
      }

      expect(cache.size).toBeLessThanOrEqual(5);
      expect(cache.has("k-1")).toBe(false);
      expect(revoked).toContain("blob:pressmake://workbench/glb-1");
      expect(revoked).not.toContain("blob:pressmake://workbench/glb-30");

      // Oversized payload (> maxBytes) MUST NOT be stored and MUST NOT evict healthy hot entries
      const sizeBefore = cache.size;
      const hugeRes = putBoundedMediaPreviewCache(
        cache,
        "k-huge",
        makeMedia(999, 50_000, "data:model/gltf-binary;base64," + "X".repeat(30_000)),
        { maxBytes: 10_000, maxEntries: 5 },
      );
      expect(hugeRes.stored).toBe(false);
      expect(cache.has("k-huge")).toBe(false);
      expect(cache.size).toBe(sizeBefore);

      clearBoundedMediaPreviewCache(cache);
      expect(cache.size).toBe(0);
      expect(revoked).toContain("blob:pressmake://workbench/glb-30");
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe("Workbench evidence uiCraft canonical harmonization & summaries", () => {
  const digest = "f".repeat(64);
  const baseQuality = {
    schemaVersion: 1 as const,
    artifactDigestHex: digest,
    suiteVersion: "2.0.0",
    archetypeId: "custom-3d-runtime",
    renderBackend: "webgl2",
    tier: "deliverable" as const,
    score0to10: 9.5,
    createdAt: "2026-12-09T00:00:00.000Z",
    rejectionReasons: [],
    checks: [
      { id: "audio_responsiveness" as const, name: "Audio", required: true, passed: true, score: 1, detail: "ok" },
    ],
  };

  function makeEvidence(overrides?: Partial<RevisionEvidenceResponse["evidence"]>): RevisionEvidenceResponse["evidence"] {
    return {
      evidenceId: "ev-wb-1",
      artifactDigestHex: digest,
      testSuiteVersion: "2.0.0",
      seed: 1,
      startSceneId: "arena",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "gameplay_verified",
      promotable: true,
      environments: [],
      assertions: [],
      contactSheetPaths: [],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 50,
      createdAt: "2026-12-09T00:00:00.000Z",
      ...overrides,
    };
  }

  it("preserves exact qualityAssessment summary shape when uiCraft is absent", () => {
    expect(summarizeRevisionEvidence(makeEvidence({ qualityAssessment: baseQuality }))).toEqual({
      label: "玩法与自动质量检查通过",
      qualityGaps: [],
    });
  });

  it("harmonizes uiCraft from visualAssessment.uiCraft and top-level uiCraft and reflects fix_first / missing status cleanly", () => {
    const failingUiCraft = {
      policyVersion: "ui-craft-v1" as const,
      profile: "fighting-ui-v1" as const,
      status: "measured" as const,
      verdict: "fix_first" as const,
      artifactDigestHex: digest,
      noticeZh: "游戏界面待调整" as const,
      viewports: [
        {
          viewportId: "mobile" as const,
          phase: "playing",
          status: "measured" as const,
          findings: [
            {
              code: "GAME_CONTROL_EMOJI" as const,
              severity: "blocking" as const,
              confidence: "confirmed" as const,
              viewportId: "mobile" as const,
              phase: "playing",
              target: "btn-strike",
              message: "Emoji icon found",
            },
          ],
        },
      ],
      findings: [],
    };

    // Nested visualAssessment.uiCraft (legacy shape) blocks "deliverable" green badge
    const nestedEv = makeEvidence({
      qualityAssessment: baseQuality,
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: digest,
        rubricVersion: "visual-craft-v1",
        score0to100: 88,
        threshold0to100: 75,
        verdict: "fix_first",
        subscores: {
          heroSilhouette: 88,
          worldComposition: 88,
          lightingMaterials: 88,
          artCohesion: 88,
          motionEffects: 88,
          gameplayReadability: 88,
        },
        blockingIssues: [],
        uiCraft: failingUiCraft,
        createdAt: "2026-12-09T00:00:00.000Z",
      },
    });
    const fromNested = summarizeRevisionEvidence(nestedEv);
    expect(fromNested.label).toBe("玩法通过 · 游戏界面待调整");
    expect(fromNested.qualityGaps).toEqual(["控件使用了 Emoji 图标"]);
    expect(fromNested.uiCraftStatus).toBe("fix_first");
    expect(fromNested.uiCraftFindings).toEqual(["[mobile/playing] 控件使用了 Emoji 图标 (btn-strike)"]);

    const conflict = summarizeRevisionEvidence({
      ...nestedEv,
      uiCraft: { ...failingUiCraft, verdict: "pass" },
    });
    expect(conflict).toEqual({
      label: "玩法通过 · 游戏界面未核验",
      qualityGaps: ["界面工艺检查报告不一致"],
      uiCraftStatus: "missing",
    });

    // Top-level uiCraft produces identical summary and feeds buildPlaytestPolishPrompt
    const topEv = makeEvidence({
      qualityAssessment: {
        ...baseQuality,
        tier: "playable_needs_polish",
        score0to10: 7,
        checks: [{ id: "audio_responsiveness", name: "Audio", required: true, passed: false, score: 0, detail: "No cue" }],
      },
      uiCraft: failingUiCraft,
    });
    const fromTop = summarizeRevisionEvidence(topEv);
    expect(fromTop.label).toBe("玩法通过 · 还需打磨");
    expect(fromTop.qualityGaps).toEqual(["交互音效", "控件使用了 Emoji 图标"]);
    const prompt = buildPlaytestPolishPrompt(topEv, [{ name: "desktop-action.png", dataUrl: "data:image/png;base64,AA==" }]);
    expect(prompt).toContain("自动试玩未确认：交互音效、控件使用了 Emoji 图标");
    expect(prompt).toContain("界面工艺检查发现：[mobile/playing] 控件使用了 Emoji 图标 (btn-strike)");

    // Missing fighting-ui-v1 evidence reports 游戏界面未核验
    const missingSummary = summarizeRevisionEvidence(
      makeEvidence({
        qualityAssessment: baseQuality,
        uiCraft: {
          policyVersion: "ui-craft-v1",
          profile: "fighting-ui-v1",
          status: "missing",
          verdict: "fix_first",
          artifactDigestHex: digest,
          noticeZh: "游戏界面未核验",
          viewports: [],
          findings: [],
        },
      }),
    );
    expect(missingSummary.label).toBe("玩法通过 · 游戏界面未核验");
    expect(missingSummary.qualityGaps).toEqual(["游戏界面未核验"]);
    expect(missingSummary.uiCraftStatus).toBe("missing");

    // Wrong-artifact uiCraft digest is ignored just like wrong-artifact qualityAssessment
    expect(
      summarizeRevisionEvidence(
        makeEvidence({
          qualityAssessment: baseQuality,
          uiCraft: { ...failingUiCraft, artifactDigestHex: "0".repeat(64) },
        }),
      ),
    ).toEqual({
      label: "玩法与自动质量检查通过",
      qualityGaps: [],
    });
  });

  it("reports missing evidence when a fighting UI Craft pass lacks required frame tuples", () => {
    const summary = summarizeRevisionEvidence(makeEvidence({
      qualityAssessment: baseQuality,
      environments: [{
        browserName: "chromium",
        browserVersion: "136.0.0.0",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: "desktop",
        viewportWidth: 1280,
        viewportHeight: 720,
      }],
      uiCraft: {
        policyVersion: "ui-craft-v1",
        profile: "fighting-ui-v1",
        status: "measured",
        verdict: "pass",
        artifactDigestHex: digest,
        viewports: [],
        findings: [],
      },
    }));
    expect(summary).toEqual({
      label: "玩法通过 · 游戏界面未核验",
      qualityGaps: ["游戏界面未核验"],
      uiCraftStatus: "missing",
    });
  });

  it("surfaces ui-craft-v2 redline labels (timer, portrait height, hint overlap) and flags missing v2 measurements while staying backward-compatible with ui-craft-v1", () => {
    const v2FindingsEv = makeEvidence({
      qualityAssessment: baseQuality,
      uiCraft: {
        policyVersion: "ui-craft-v2",
        profile: "fighting-ui-v1",
        status: "measured",
        verdict: "fix_first",
        artifactDigestHex: digest,
        noticeZh: "游戏界面待调整",
        viewports: [
          {
            viewportId: "desktop",
            phase: "playing",
            status: "measured",
            findings: [
              {
                code: "ROUND_TIMER_OFF_CENTER",
                severity: "blocking",
                confidence: "confirmed",
                viewportId: "desktop",
                phase: "playing",
                target: "round-timer",
                message: "Timer center drifts 128px from content center",
              },
            ],
          },
          {
            viewportId: "mobile",
            phase: "playing",
            status: "measured",
            findings: [
              {
                code: "PORTRAIT_FIGHTER_TOO_SMALL",
                severity: "blocking",
                confidence: "confirmed",
                viewportId: "mobile",
                phase: "playing",
                target: "hero",
                message: "Visible fighter height 14% < 20%",
              },
              {
                code: "FIRST_ACTION_HINT_OVERLAPS_FOCUS",
                severity: "blocking",
                confidence: "confirmed",
                viewportId: "mobile",
                phase: "playing",
                target: "hero",
                message: "Hint overlaps active fighter focus",
              },
            ],
          },
        ],
        findings: [],
      },
    });
    const summary = summarizeRevisionEvidence(v2FindingsEv);
    expect(summary.label).toBe("玩法通过 · 游戏界面待调整");
    expect(summary.qualityGaps).toEqual([
      "桌面端回合计时器未居中",
      "竖屏角色可视高度过小",
      "首操作提示遮挡角色焦点",
    ]);
    expect(summary.uiCraftStatus).toBe("fix_first");

    // v2 report claiming pass without required v2 measurements -> 游戏界面未核验
    const sha = "c".repeat(64);
    const v2PassWithoutMeasurements = makeEvidence({
      qualityAssessment: baseQuality,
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
      uiCraft: {
        policyVersion: "ui-craft-v2",
        profile: "fighting-ui-v1",
        status: "measured",
        verdict: "pass",
        artifactDigestHex: digest,
        viewports: [
          {
            viewportId: "desktop",
            phase: "menu",
            status: "measured",
            findings: [],
            frames: [
              { role: "title", path: "frames/d-t.png", sha256Hex: sha, tick: 1, seed: 1, sceneId: "arena" },
              { role: "title-world", path: "frames/d-tw.png", sha256Hex: sha, tick: 1, seed: 1, sceneId: "arena" },
            ],
          },
          {
            viewportId: "desktop",
            phase: "playing",
            status: "measured",
            findings: [],
            frames: [
              { role: "before-hit", path: "frames/d-b.png", sha256Hex: sha, tick: 10, seed: 1, sceneId: "arena" },
              { role: "hold", path: "frames/d-h.png", sha256Hex: sha, tick: 15, seed: 1, sceneId: "arena" },
              { role: "settled", path: "frames/d-s.png", sha256Hex: sha, tick: 30, seed: 1, sceneId: "arena" },
            ],
          },
        ],
        findings: [],
      },
    });
    expect(summarizeRevisionEvidence(v2PassWithoutMeasurements)).toEqual({
      label: "玩法通过 · 游戏界面未核验",
      qualityGaps: ["游戏界面未核验"],
      uiCraftStatus: "missing",
    });

    // Historical ui-craft-v1 complete pass remains readable as passing in workbench history
    const legacyV1Pass = makeEvidence({
      qualityAssessment: baseQuality,
      environments: v2PassWithoutMeasurements.environments,
      uiCraft: {
        ...v2PassWithoutMeasurements.uiCraft!,
        policyVersion: "ui-craft-v1",
      },
    });
    expect(summarizeRevisionEvidence(legacyV1Pass)).toEqual({
      label: "玩法与自动质量检查通过",
      qualityGaps: [],
      uiCraftStatus: "pass",
    });
  });
});

describe("Wave 1B — Workbench Honest Status Badges (visual-review-v2 vs legacy-proxy, zh-CN & en-US 0 CJK leak)", () => {
  const digest = "e".repeat(64);
  const dualEnvs: RevisionEvidenceResponse["evidence"]["environments"] = [
    {
      browserName: "chromium",
      browserVersion: "156.0.0.0",
      gpuBackend: "ANGLE Metal",
      renderMode: "hardware",
      webgl2Available: true,
      viewportId: "desktop",
      viewportWidth: 1280,
      viewportHeight: 720,
    },
    {
      browserName: "chromium",
      browserVersion: "156.0.0.0",
      gpuBackend: "ANGLE Metal",
      renderMode: "hardware",
      webgl2Available: true,
      viewportId: "mobile",
      viewportWidth: 390,
      viewportHeight: 844,
    },
  ];

  function makeV2Evidence(
    overrides?: Partial<RevisionEvidenceResponse["evidence"]>,
  ): RevisionEvidenceResponse["evidence"] {
    return {
      evidenceId: "ev-v2-wb",
      artifactDigestHex: digest,
      testSuiteVersion: "1.1.0",
      seed: 42,
      startSceneId: "main",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "gameplay_verified",
      promotable: true,
      visualGateMode: "visual-review-v2",
      playabilityStatus: "verified",
      visualDeliveryStatus: "pending_visual_review",
      environments: dualEnvs,
      assertions: [
        { id: "boot_no_errors", viewportId: "desktop", name: "Boot", mandatory: true, passed: true },
        { id: "real_input_moves_player", viewportId: "desktop", name: "Input", mandatory: true, passed: true },
      ],
      contactSheetPaths: ["frames/02-desktop-playing.png"],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 220,
      createdAt: "2026-12-14T00:00:00.000Z",
      ...overrides,
    };
  }

  const manifestHash = "b".repeat(64);
  const passingVerdict = VisualCriticVerdictSchema.parse({
    reviewVersion: 1,
    artifactDigestHex: digest,
    evidenceManifestHash: manifestHash,
    reviewerModelId: "blind-critic-v1",
    blindIsolationVerified: true,
    dimensionScores: [
      { dimension: "composition_spatial_depth", score: 84, rationale: "Layered skyline depth." },
      { dimension: "lighting_pbr_reflections", score: 85, rationale: "Perspective wet reflections." },
      { dimension: "geometry_proportion", score: 84, rationale: "Crisp forms." },
      { dimension: "atmosphere_color_cohesion", score: 84, rationale: "Balanced contrast." },
      { dimension: "motion_camera_craft", score: 84, rationale: "Stable framing." },
      { dimension: "gameplay_readability", score: 84, rationale: "Readable targets." },
    ],
    overallScore: 84,
    minCriticalScore: 84,
    defects: [],
    unmetUserRequirements: [],
    confidence: 0.94,
    decision: "visual_passed",
    reviewedAtIso: "2026-12-14T00:10:00.000Z",
  });

  const baseRev = {
    evidenceId: "ev-v2-wb",
    verificationTrack: "full_gate" as const,
    needsFullShipCheck: false,
  };

  afterEach(() => {
    setActiveWorkbenchLocale("zh-CN");
  });

  it("displays honest pending_visual_review copy for visual-review-v2 (never claims 3A visual passed)", () => {
    const ev = makeV2Evidence({ visualDeliveryStatus: "pending_visual_review" });
    const resp = { revision: { revision: 1 }, evidence: ev, frames: [] } as unknown as RevisionEvidenceResponse;

    setActiveWorkbenchLocale("zh-CN");
    const summaryZh = summarizeRevisionEvidence(ev);
    expect(summaryZh.label).toBe("可玩检查通过 · 画质待评审");
    expect(summaryZh.visualGateMode).toBe("visual-review-v2");
    expect(summaryZh.visualDeliveryStatus).toBe("pending_visual_review");

    const pillZh = resolveVerifyPillState(baseRev, resp);
    expect(pillZh).toEqual({
      label: "可玩检查通过 · 画质待评审",
      status: "pending_visual",
    });

    setActiveWorkbenchLocale("en-US");
    const summaryEn = summarizeRevisionEvidence(ev);
    expect(summaryEn.label).toBe("Playable · Visual review pending");
    expect(/[\u4e00-\u9fff]/.test(summaryEn.label)).toBe(false);

    const pillEn = resolveVerifyPillState(baseRev, resp);
    expect(pillEn).toEqual({
      label: "Playable · Visual review pending",
      status: "pending_visual",
    });
    expect(/[\u4e00-\u9fff]/.test(pillEn.label)).toBe(false);
  });

  it("item339 requires a passing critic verdict bound to the displayed artifact", () => {
    const ev = makeV2Evidence({ visualDeliveryStatus: "visual_passed", visualCriticVerdict: passingVerdict });
    const resp = { revision: { revision: 2 }, evidence: ev, frames: [] } as unknown as RevisionEvidenceResponse;
    const bare = makeV2Evidence({ visualDeliveryStatus: "visual_passed" });
    const mismatched = makeV2Evidence({ ...ev, artifactDigestHex: "c".repeat(64) });

    for (const [locale, passed, pending] of [
      ["zh-CN", "画质评审通过（84/100）", "可玩检查通过 · 画质待评审"],
      ["en-US", "Visual review passed (84/100)", "Playable · Visual review pending"],
    ] as const) {
      setActiveWorkbenchLocale(locale);
      expect(summarizeRevisionEvidence(ev)).toMatchObject({ label: passed, visualDeliveryStatus: "visual_passed" });
      expect(resolveVerifyPillState(baseRev, resp)).toEqual({ label: passed, status: "passed", visualCriticScore: 84 });
      for (const evidence of [bare, mismatched]) {
        expect(summarizeRevisionEvidence(evidence).label).toBe(pending);
        expect(resolveVerifyPillState(baseRev, { ...resp, evidence })).toEqual({ label: pending, status: "pending_visual" });
      }
    }
  });

  it("displays unresolved visual defect summary when visualDeliveryStatus === visual_needs_refinement", () => {
    const ev = makeV2Evidence({
      visualDeliveryStatus: "visual_needs_refinement",
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: digest,
        rubricVersion: "visual-review-v2",
        score0to100: 0,
        threshold0to100: 75,
        verdict: "needs_polish",
        subscores: {
          heroSilhouette: 0,
          worldComposition: 0,
          lightingMaterials: 0,
          artCohesion: 0,
          motionEffects: 0,
          gameplayReadability: 0,
        },
        blockingIssues: [
          "Wet road lacks perspective-matched neon reflection in drift shot",
          "Repeating bright facade stripes break midground depth",
        ],
        visualGateMode: "visual-review-v2",
        visualDeliveryStatus: "visual_needs_refinement",
        createdAt: "2026-12-14T00:00:00.000Z",
      },
    });
    const resp = { revision: { revision: 3 }, evidence: ev, frames: [] } as unknown as RevisionEvidenceResponse;

    setActiveWorkbenchLocale("zh-CN");
    const summaryZh = summarizeRevisionEvidence(ev);
    expect(summaryZh.label).toBe("可玩通过 · 画质待精修");
    expect(summaryZh.visualDefectSummary).toEqual([
      "Wet road lacks perspective-matched neon reflection in drift shot",
      "Repeating bright facade stripes break midground depth",
    ]);
    const pillZh = resolveVerifyPillState(baseRev, resp);
    expect(pillZh.status).toBe("needs_refinement");
    expect(pillZh.label).toBe("可玩通过 · 画质待精修");
    expect(pillZh.defectSummary).toHaveLength(2);

    setActiveWorkbenchLocale("en-US");
    const summaryEn = summarizeRevisionEvidence(ev);
    expect(summaryEn.label).toBe("Playable · Visual refinement needed");
    expect(/[\u4e00-\u9fff]/.test(summaryEn.label)).toBe(false);
    const pillEn = resolveVerifyPillState(baseRev, resp);
    expect(pillEn.label).toBe("Playable · Visual refinement needed");
    expect(/[\u4e00-\u9fff]/.test(pillEn.label)).toBe(false);
  });

  it("clearly marks legacy-proxy historical records as legacy technical checks in both zh-CN and en-US", () => {
    const legacyEv = makeV2Evidence({
      visualGateMode: "legacy-proxy",
      visualDeliveryStatus: "legacy_proxy_only",
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: digest,
        rubricVersion: "visual-craft-v2",
        score0to100: 100,
        threshold0to100: 75,
        verdict: "ship",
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
      },
    });
    const resp = { revision: { revision: 1 }, evidence: legacyEv, frames: [] } as unknown as RevisionEvidenceResponse;

    setActiveWorkbenchLocale("zh-CN");
    expect(summarizeRevisionEvidence(legacyEv).label).toBe("兼容技术检查通过（历史代理）");
    expect(resolveVerifyPillState(baseRev, resp)).toEqual({
      label: "兼容技术检查通过（双视口）",
      status: "legacy",
    });

    setActiveWorkbenchLocale("en-US");
    const summaryEn = summarizeRevisionEvidence(legacyEv);
    expect(summaryEn.label).toBe("Legacy technical check passed");
    expect(/[\u4e00-\u9fff]/.test(summaryEn.label)).toBe(false);
    const pillEn = resolveVerifyPillState(baseRev, resp);
    expect(pillEn).toEqual({
      label: "Legacy technical check passed (Desktop + Touch)",
      status: "legacy",
    });
    expect(/[\u4e00-\u9fff]/.test(pillEn.label)).toBe(false);
  });

  it("keeps a fast template seal unchecked while loading and after reading the ledger", () => {
    const rev = { evidenceId: "tpl-baseline-1", needsFullShipCheck: true };
    const evidence = makeV2Evidence({
      ...rev, verificationLevel: "boot_smoke_only", promotable: false, assertions: [],
      hookDetected: false, environments: [{ ...dualEnvs[0]!, browserName: "template-baseline" }],
    });
    const response = { revision: rev, evidence, frames: [] } as unknown as RevisionEvidenceResponse;
    setActiveWorkbenchLocale("zh-CN");
    for (const data of [undefined, response]) {
      expect(resolveVerifyPillState(rev, data)).toEqual({status: "unchecked", label: "未运行自动检查"});
    }
    expect(summarizeRevisionEvidence(evidence).label).toBe("未运行自动检查");
    const failed = { ...evidence, verificationLevel: "failed" as const, pageErrors: ["load failed"] };
    expect(resolveVerifyPillState(rev, { ...response, evidence: failed }).status).toBe("failed");
    expect(resolveVerifyPillState(rev, { ...response, evidence: { ...evidence, environments: dualEnvs } }).status)
      .toBe("failed");
  });

  it("does not infer a pass for failed checks, pending checks or unverified templates in history", () => {
    const response = makeEvidencePayload(1, "");
    const rev = Object.assign(response.revision, {
      evidenceId: "ev-1", artifactDigestHex: "a".repeat(64),
      verificationTrack: "full_gate" as const, needsFullShipCheck: false,
    });
    const evidence = makeV2Evidence({ verificationLevel: "gameplay_verified", promotable: true });
    const label = (patch: Partial<typeof evidence>) =>
      revisionCheckLabel(rev, { ...response, evidence: { ...evidence, ...patch } }, "en-US");
    expect(label({ verificationLevel: "failed" })).toBe("Auto-check failed");
    expect(label({ pageErrors: ["load error"] })).toBe("Auto-check failed");
    expect(label({ playabilityStatus: "failed" })).toBe("Auto-check failed");
    expect(label({ needsFullShipCheck: true })).toBe("Basic checks passed");
    expect(label({ verificationLevel: "boot_smoke_only" })).toBe("Boot check only");
    expect(revisionCheckLabel({ ...rev, evidenceId: "" }, undefined, "zh-CN")).toBe("暂无检查结果");
    expect(revisionCheckLabel({ ...rev, evidenceId: "tpl-baseline-demo" }, undefined, "zh-CN")).toBe("未运行自动检查");
    expect(revisionCheckLabel(rev, undefined, "zh-CN")).toBe("试玩检查通过");
  });

  it("reports failed playability honestly even if visualDeliveryStatus is pending", () => {
    const failedEv = makeV2Evidence({
      playabilityStatus: "failed",
      promotable: false,
      verificationLevel: "failed",
    });
    const resp = { revision: { revision: 1 }, evidence: failedEv, frames: [] } as unknown as RevisionEvidenceResponse;

    setActiveWorkbenchLocale("zh-CN");
    expect(resolveVerifyPillState(baseRev, resp)).toEqual({
      label: "自动检查未通过",
      status: "failed",
    });
    setActiveWorkbenchLocale("en-US");
    expect(resolveVerifyPillState(baseRev, resp)).toEqual({
      label: "Auto-check failed",
      status: "failed",
    });
  });

  it("Wave 2D: renders honest neutral visualCriticVerdict scores, targeted refinement round/defects, and 0 CJK in en-US", () => {
    const passedCriticEv = makeV2Evidence({
      visualDeliveryStatus: "visual_passed",
      visualCriticVerdict: passingVerdict,
    });
    const passedResp = { revision: { revision: 2 }, evidence: passedCriticEv, frames: [] } as unknown as RevisionEvidenceResponse;

    setActiveWorkbenchLocale("zh-CN");
    expect(summarizeRevisionEvidence(passedCriticEv).label).toBe("画质评审通过（84/100）");
    expect(resolveVerifyPillState(baseRev, passedResp)).toEqual({
      label: "画质评审通过（84/100）",
      status: "passed",
      visualCriticScore: 84,
    });

    setActiveWorkbenchLocale("en-US");
    const passedEn = summarizeRevisionEvidence(passedCriticEv);
    expect(passedEn.label).toBe("Visual review passed (84/100)");
    expect(/[\u4e00-\u9fff]/.test(passedEn.label)).toBe(false);
    const passedPillEn = resolveVerifyPillState(baseRev, passedResp);
    expect(passedPillEn).toEqual({
      label: "Visual review passed (84/100)",
      status: "passed",
      visualCriticScore: 84,
    });
    expect(/[\u4e00-\u9fff]/.test(passedPillEn.label)).toBe(false);

    // Targeted refinement with 2 localized defects in Round 1/3
    const refineCriticEv = makeV2Evidence({
      visualDeliveryStatus: "visual_needs_refinement",
      visualCriticVerdict: {
        reviewVersion: 1,
        artifactDigestHex: digest,
        evidenceManifestHash: manifestHash,
        reviewerModelId: "blind-critic-v1",
        blindIsolationVerified: true,
        dimensionScores: [
          { dimension: "lighting_pbr_reflections", score: 63, rationale: "Chalky puddles." },
          { dimension: "geometry_proportion", score: 71, rationale: "Coarse barrier props." },
        ],
        overallScore: 69,
        minCriticalScore: 63,
        defects: [
          {
            defectId: "def-1",
            severity: "blocker",
            dimension: "lighting_pbr_reflections",
            frameIds: ["Frame 1"],
            regionHint: "Wet road foreground",
            observedProblem: "Puddles appear chalky without perspective reflections",
            targetSlotOrModule: "src/render/wet-road.ts",
            reproducibleCheck: "Inspect main straight at tick 24",
          },
          {
            defectId: "def-2",
            severity: "major",
            dimension: "geometry_proportion",
            frameIds: ["Frame 1"],
            regionHint: "Left skyline",
            observedProblem: "Repeating striped facade boxes flatten midground depth",
            targetSlotOrModule: "src/world/buildings.ts",
            reproducibleCheck: "Inspect clean frame left horizon",
          },
        ],
        unmetUserRequirements: [],
        confidence: 0.91,
        decision: "needs_targeted_refinement",
        reviewedAtIso: "2026-12-14T00:11:00.000Z",
      },
    });
    const refineResp = { revision: { revision: 3 }, evidence: refineCriticEv, frames: [] } as unknown as RevisionEvidenceResponse;

    setActiveWorkbenchLocale("zh-CN");
    const refineZh = summarizeRevisionEvidence(refineCriticEv, { refinementRound: 1, maxRefinementRounds: 3 });
    expect(refineZh.label).toBe("待定点精修（2 项缺陷 · 第 1/3 轮）");
    expect(refineZh.visualCriticDefects).toHaveLength(2);
    expect(refineZh.visualCriticDefects![0]).toEqual({
      regionHint: "Wet road foreground",
      observedProblem: "Puddles appear chalky without perspective reflections",
      severity: "blocker",
    });
    const refinePillZh = resolveVerifyPillState(baseRev, refineResp, { refinementRound: 1, maxRefinementRounds: 3 });
    expect(refinePillZh.status).toBe("needs_refinement");
    expect(refinePillZh.label).toBe("待定点精修（2 项缺陷 · 第 1/3 轮）");
    expect(refinePillZh.visualCriticDefects).toHaveLength(2);

    setActiveWorkbenchLocale("en-US");
    const refineEn = summarizeRevisionEvidence(refineCriticEv, { refinementRound: 1, maxRefinementRounds: 3 });
    expect(refineEn.label).toBe("Targeted refinement needed (2 defects · Round 1/3)");
    expect(/[\u4e00-\u9fff]/.test(refineEn.label)).toBe(false);
    const refinePillEn = resolveVerifyPillState(baseRev, refineResp, { refinementRound: 1, maxRefinementRounds: 3 });
    expect(refinePillEn.label).toBe("Targeted refinement needed (2 defects · Round 1/3)");
    expect(/[\u4e00-\u9fff]/.test(refinePillEn.label)).toBe(false);

    // Forged visual_passed verdict below score 80 MUST NOT render as passed in UI
    const forgedEv = makeV2Evidence({
      visualDeliveryStatus: "visual_passed",
      visualCriticVerdict: {
        ...passedCriticEv.visualCriticVerdict!,
        overallScore: 72,
        minCriticalScore: 72,
        dimensionScores: [{ dimension: "composition_spatial_depth", score: 72, rationale: "Below gate." }],
        decision: "visual_passed",
      },
    });
    const forgedResp = { revision: { revision: 4 }, evidence: forgedEv, frames: [] } as unknown as RevisionEvidenceResponse;
    expect(summarizeRevisionEvidence(forgedEv).visualDeliveryStatus).toBe("visual_needs_refinement");
    expect(resolveVerifyPillState(baseRev, forgedResp).status).toBe("needs_refinement");

    // Dynamic Chinese critic defects rendered in en-US MUST fall back to clean English with ZERO CJK leaks
    const zhDefectsEv = makeV2Evidence({
      visualDeliveryStatus: "visual_needs_refinement",
      visualCriticVerdict: {
        reviewVersion: 1,
        artifactDigestHex: digest,
        evidenceManifestHash: manifestHash,
        reviewerModelId: "blind-critic-v1",
        blindIsolationVerified: true,
        dimensionScores: [
          { dimension: "lighting_pbr_reflections", score: 61, rationale: "湿路反射失真" },
        ],
        overallScore: 68,
        minCriticalScore: 61,
        defects: [
          {
            defectId: "def-zh-1",
            severity: "blocker",
            dimension: "lighting_pbr_reflections",
            frameIds: ["Frame 1"],
            regionHint: "左下角湿滑路面",
            observedProblem: "水洼泛白且缺乏真实倒影",
            targetSlotOrModule: "src/render/wet-road.ts",
            reproducibleCheck: "检查直道倒影",
          },
        ],
        unmetUserRequirements: ["缺少真实雨夜动态反射"],
        confidence: 0.9,
        decision: "needs_targeted_refinement",
        reviewedAtIso: "2026-12-14T00:12:00.000Z",
      },
    });
    const zhDefectsResp = { revision: { revision: 5 }, evidence: zhDefectsEv, frames: [] } as unknown as RevisionEvidenceResponse;

    setActiveWorkbenchLocale("en-US");
    const enSummary = summarizeRevisionEvidence(zhDefectsEv, { refinementRound: 1, maxRefinementRounds: 3 });
    expect(/[\u4e00-\u9fff]/.test(enSummary.label)).toBe(false);
    expect(enSummary.visualCriticDefects).toHaveLength(1);
    expect(/[\u4e00-\u9fff]/.test(enSummary.visualCriticDefects![0]!.regionHint)).toBe(false);
    expect(/[\u4e00-\u9fff]/.test(enSummary.visualCriticDefects![0]!.observedProblem)).toBe(false);
    expect(enSummary.visualCriticDefects![0]!.regionHint).toContain("Lighting, PBR & reflections");
    expect(enSummary.visualCriticDefects![0]!.observedProblem).toContain("Blocker");
    for (const line of enSummary.visualDefectSummary ?? []) {
      expect(/[\u4e00-\u9fff]/.test(line)).toBe(false);
    }
    const enPill = resolveVerifyPillState(baseRev, zhDefectsResp, { refinementRound: 1, maxRefinementRounds: 3 });
    expect(/[\u4e00-\u9fff]/.test(enPill.label)).toBe(false);
    for (const line of enPill.defectSummary ?? []) {
      expect(/[\u4e00-\u9fff]/.test(line)).toBe(false);
    }
    for (const d of enPill.visualCriticDefects ?? []) {
      expect(/[\u4e00-\u9fff]/.test(d.regionHint)).toBe(false);
      expect(/[\u4e00-\u9fff]/.test(d.observedProblem)).toBe(false);
    }
  });
});
