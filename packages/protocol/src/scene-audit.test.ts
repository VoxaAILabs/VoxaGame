import { describe, expect, it } from "vitest";
import {
  ModelSurfaceEvidenceSchema,
  SCENE_AUDIT_METRIC_CLASSIFICATIONS,
  SCENE_AUDIT_THRESHOLDS,
  classifySceneAuditFinding,
  classifySceneAuditMetric,
  evaluateSceneAuditFindings,
  isDiagnosticSceneAuditMetric,
  isHardTechnicalSceneAuditDefect,
  normalizeSceneAuditArtStyle,
  normalizeSceneAuditViewportReport,
  partitionSceneAuditFindings,
  resolveEffectiveSceneAuditCameraStyle,
  resolveProjectSceneAuditPolicy,
  resolveStylizedSceneAuditStyle,
  summarizeSceneAudits,
  type SceneAuditMetricsInput,
} from "./index.js";

const BASE_LIT_AUDIT: SceneAuditMetricsInput = {
  probeDetected: true,
  shadowMapEnabled: true,
  activeShadowLightCount: 1,
  visibleShadowCasterCount: 4,
  visibleShadowReceiverCount: 4,
  shadowReceiverDeltaRatio: 0.08,
  unlitOpaqueWorldMeshRatio: 0,
  unlitOpaqueWorldTriangleRatio: 0,
  repeatedPrimitiveDressingInstances: 4,
  texturedWorldSurfaceCount: 4,
  heroViewportWidthRatio: 0.2,
  heroClipped: false,
  worldLuminanceSpreadP95P10: 0.35,
};

describe("scene-audit HERO_FRAMING_OFF thresholds for third-person vs top-down-arena (MOBA)", () => {
  it("keeps the default third-person [0.08, 0.72] framing bounds strictly unchanged", () => {
    expect(SCENE_AUDIT_THRESHOLDS.minHeroViewportWidthRatio).toBe(0.08);
    expect(SCENE_AUDIT_THRESHOLDS.topDownArenaMinHeroViewportWidthRatio).toBe(0.055);
    expect(SCENE_AUDIT_THRESHOLDS.maxHeroViewportWidthRatio).toBe(0.72);

    // 0.0749 warns in default third-person framing.
    const thirdPersonTooSmall = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.0749 },
      "stylized-cel",
      { lighting: "daylight", setting: "land" },
    );
    expect(thirdPersonTooSmall).toContainEqual(
      expect.objectContaining({
        code: "HERO_FRAMING_OFF",
        severity: "warning",
        metric: 0.0749,
      }),
    );
    expect(thirdPersonTooSmall.find((f) => f.code === "HERO_FRAMING_OFF")?.message).toContain("[0.08, 0.72]");

    // 0.08 passes in default third-person framing.
    const thirdPersonExactMin = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.08 },
      "stylized-cel",
      { lighting: "daylight", setting: "land" },
    );
    expect(thirdPersonExactMin.some((f) => f.code === "HERO_FRAMING_OFF")).toBe(false);
  });

  it("relaxes HERO_FRAMING_OFF lower bound to 0.055 for top-down-arena / MOBA policy while still blocking extreme or oversized framing", () => {
    const mobaPolicy = resolveProjectSceneAuditPolicy(
      "做一个类《王者荣耀》3D MOBA 俯视角中路竞技游戏",
      "stylized-cel",
      "custom-3d-runtime",
    );
    expect(mobaPolicy.cameraStyle).toBe("top-down-arena");

    // 0.0749 (real MOBA dogfood width) and exact 0.055 boundary pass cleanly with zero defects.
    for (const widthRatio of [0.0749, 0.055, 0.12, 0.72]) {
      const ok = evaluateSceneAuditFindings(
        { ...BASE_LIT_AUDIT, heroViewportWidthRatio: widthRatio },
        "stylized-cel",
        mobaPolicy,
      );
      expect(ok, `widthRatio=${widthRatio}`).toEqual([]);
    }

    // Below 0.055 (0.054) still warns with [0.055, 0.72].
    const belowMin = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.054 },
      "stylized-cel",
      mobaPolicy,
    );
    const belowMinFinding = belowMin.find((f) => f.code === "HERO_FRAMING_OFF");
    expect(belowMinFinding).toMatchObject({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.054 });
    expect(belowMinFinding?.message).toContain("[0.055, 0.72]");

    // Extreme tiny (< 0.04) is STILL blocking!
    const tinyBlocking = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.039 },
      "stylized-cel",
      mobaPolicy,
    );
    expect(tinyBlocking).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "blocking", metric: 0.039 }),
    );

    // Oversized (> 0.72 warning, > 0.85 blocking) and clipped hero are STILL strictly enforced!
    const oversizedWarning = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.73 },
      "stylized-cel",
      mobaPolicy,
    );
    expect(oversizedWarning).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.73 }),
    );

    const oversizedBlocking = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.86 },
      "stylized-cel",
      mobaPolicy,
    );
    expect(oversizedBlocking).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "blocking", metric: 0.86 }),
    );

    const clipped = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, heroViewportWidthRatio: 0.0749, heroClipped: true },
      "stylized-cel",
      mobaPolicy,
    );
    expect(clipped).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "blocking" }),
    );
  });

  it("keeps the default threshold when only the scene report declares an arena camera", () => {
    const normalized = normalizeSceneAuditViewportReport(
      { ...BASE_LIT_AUDIT, cameraStyle: "top-down-arena", heroViewportWidthRatio: 0.06 },
      "stylized-cel",
      { lighting: "daylight", setting: "land" },
    );
    expect(normalized.cameraStyle).toBe("top-down-arena");
    expect(normalized.defects).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.06 }),
    );

    // Explicit third-person policy overrides scene-declared cameraStyle.
    const overridden = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, cameraStyle: "top-down-arena", heroViewportWidthRatio: 0.06 },
      "stylized-cel",
      { lighting: "daylight", setting: "land", cameraStyle: "third-person" },
    );
    expect(overridden).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.06 }),
    );
  });

  it("auto-recognizes top-down-arena from verified overhead camera pitch when legacy project policy omits cameraStyle (P2-9)", () => {
    const legacyPolicy = { lighting: "daylight" as const, setting: "land" as const };

    // 1. Legacy MOBA with overhead camera (55 deg pitch) & no cameraStyle in policy -> 0 warnings at 0.078!
    const overheadMoba = normalizeSceneAuditViewportReport(
      { ...BASE_LIT_AUDIT, cameraPitchDeg: 55, heroViewportWidthRatio: 0.078 },
      "stylized-cel",
      legacyPolicy,
      { sceneId: "starfall-rift-moba" },
    );
    expect(overheadMoba.cameraPitchDeg).toBe(55);
    expect(overheadMoba.defects).toEqual([]);

    // 2. Classic isometric top-down camera (35.264 deg pitch + cameraStyle='top-down-arena') -> 0 warnings at 0.078!
    const isoArena = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, cameraStyle: "top-down-arena", cameraPitchDeg: 35.264, heroViewportWidthRatio: 0.078 },
      "stylized-cel",
      legacyPolicy,
    );
    expect(isoArena).toEqual([]);

    // 3. Normal third-person camera (shallow 18 deg pitch, no policy cameraStyle) STILL warns at 0.078!
    const thirdPerson = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, cameraPitchDeg: 18, heroViewportWidthRatio: 0.078 },
      "stylized-cel",
      legacyPolicy,
    );
    expect(thirdPerson).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.078 }),
    );

    // 4. Explicit policy.cameraStyle='third-person' STILL overrides even steep cameraPitchDeg!
    const explicitThirdPerson = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, cameraStyle: "top-down-arena", cameraPitchDeg: 58, heroViewportWidthRatio: 0.078 },
      "stylized-cel",
      { lighting: "daylight", setting: "land", cameraStyle: "third-person" },
    );
    expect(explicitThirdPerson).toContainEqual(
      expect.objectContaining({ code: "HERO_FRAMING_OFF", severity: "warning", metric: 0.078 }),
    );

    // 5. Context helper infers top-down-arena from lookSpec / prompt / sceneId cues while defaulting others to third-person.
    expect(resolveEffectiveSceneAuditCameraStyle(undefined, legacyPolicy, { sceneId: "starfall-rift-moba" })).toBe("third-person");
    expect(resolveEffectiveSceneAuditCameraStyle({ cameraStyle: "third-person", cameraPitchDeg: 59 }, legacyPolicy,
      { sceneId: "starfall-rift-moba" })).toBe("third-person");
    expect(resolveEffectiveSceneAuditCameraStyle({ cameraStyle: "top-down-arena", cameraPitchDeg: 31.999 }, legacyPolicy)).toBe("third-person");
    expect(resolveEffectiveSceneAuditCameraStyle(undefined, legacyPolicy, { lookSpecCameraStyle: "top-down-arena" })).toBe("top-down-arena");
    expect(resolveEffectiveSceneAuditCameraStyle(undefined, legacyPolicy, { sceneId: "coastal-drift" })).toBe("third-person");
  });

  it("classifies foregroundBoxScreenCoverage and repeatedPrimitiveDressingInstances as diagnostic telemetry while keeping hard technical defects blocking in visual-review-v2", () => {
    expect(classifySceneAuditMetric("foregroundBoxScreenCoverage")).toMatchObject({
      role: "diagnostic_telemetry",
      aestheticVetoAllowed: false,
    });
    expect(classifySceneAuditMetric("repeatedPrimitiveDressingInstances")).toMatchObject({
      role: "diagnostic_telemetry",
      aestheticVetoAllowed: false,
    });
    expect(isDiagnosticSceneAuditMetric("foregroundBoxScreenCoverage")).toBe(true);
    expect(isDiagnosticSceneAuditMetric("repeatedPrimitiveDressingInstances")).toBe(true);
    expect(isDiagnosticSceneAuditMetric("heroClipped")).toBe(false);
    expect(SCENE_AUDIT_METRIC_CLASSIFICATIONS.heroSafeAreaClipped.role).toBe("hard_technical_defect");

    const v2Findings = evaluateSceneAuditFindings(
      {
        ...BASE_LIT_AUDIT,
        repeatedPrimitiveDressingInstances: 90,
        foregroundBoxScreenCoverage: 0.82,
        focalGeometry: "plain-box",
        heroClipped: true,
        heroSafeAreaClipped: true,
        heroOcclusionRatio: 0.9,
      },
      "standard-pbr",
      { lighting: "daylight", setting: "land" },
      undefined,
      { mode: "visual-review-v2" },
    );

    const { hardTechnicalDefects, diagnosticTelemetry } = partitionSceneAuditFindings(v2Findings);
    // Camera clipping, occlusion, and HUD safe-area clip remain blocking hard technical defects.
    expect(hardTechnicalDefects.map((f) => f.code)).toEqual(
      expect.arrayContaining(["HERO_FRAMING_OFF", "HERO_OCCLUDED", "HERO_SAFE_AREA_CLIPPED"]),
    );
    expect(hardTechnicalDefects.every((f) => f.severity === "blocking" && isHardTechnicalSceneAuditDefect(f))).toBe(true);

    // Anti-box coverage, repeated primitive instances, and plain-box focal heuristics are non-blocking diagnostic telemetry.
    expect(diagnosticTelemetry.map((f) => f.code)).toContain("PRIMITIVE_DRESSING_SPAM");
    expect(diagnosticTelemetry.every((f) => f.severity === "warning" && classifySceneAuditFinding(f) === "diagnostic_telemetry")).toBe(true);

    // Missing focal geometry (invisible subject) IS a hard technical defect.
    const missingFocal = evaluateSceneAuditFindings(
      { ...BASE_LIT_AUDIT, focalGeometry: "missing" },
      "standard-pbr",
      { lighting: "daylight", setting: "land" },
      undefined,
      { mode: "visual-review-v2" },
    );
    expect(missingFocal).toContainEqual(
      expect.objectContaining({
        code: "HERO_OR_FLEET_COHESION",
        severity: "blocking",
        classification: "hard_technical_defect",
      }),
    );
  });

  it("Y15: downgrades repeated primitives and unlit ratios to non-blocking diagnostic telemetry for voxel/minimalist/cel/neon-vector/unlit styles while still blocking fatal defects", () => {
    const stylizedBase: SceneAuditMetricsInput = {
      ...BASE_LIT_AUDIT,
      unlitOpaqueWorldMeshRatio: 0.9,
      unlitOpaqueWorldTriangleRatio: 0.88,
      repeatedPrimitiveDressingInstances: 96,
      foregroundBoxScreenCoverage: 0.72,
      visibleModelSlots: [{ slotId: "bowl", hash: "a".repeat(64) }],
      modelSurfaces: [{
        mesh: "Bowl",
        material: "Glaze",
        triangles: 120,
        positionSample: "ae9",
        bounds: [0.2, 0.1, 0.7, 0.9],
        sourceMaps: ["map", "normalMap"],
        missingMaps: ["normalMap"],
        intent: "stylized",
        modelHash: "a".repeat(64),
      }],
    };

    // 1. Live scene declared artStyle values exempt primitive & unlit heuristics from hard blocking.
    for (const style of ["voxel", "minimalist-geometric", "cel-cartoon", "neon-vector", "stylized-unlit"] as const) {
      const summary = summarizeSceneAudits(
        [{ ...stylizedBase, artStyle: style, viewportId: "desktop" }],
        "standard-pbr",
        { lighting: "daylight", setting: "land" },
      );
      expect(summary.passed, `style=${style}`).toBe(true);
      expect(summary.viewports[0]).toMatchObject({ artStyle: style, modelSurfaces: stylizedBase.modelSurfaces,
        visibleModelSlots: stylizedBase.visibleModelSlots });
      expect(summary.blockingDefectCodes, `style=${style}`).toEqual([]);
      expect(summary.warningDefectCodes, `style=${style}`).toEqual(
        expect.arrayContaining(["UNLIT_WORLD_MATERIALS", "PRIMITIVE_DRESSING_SPAM"]),
      );
      expect(
        summary.defects
          .filter((d) => d.code === "UNLIT_WORLD_MATERIALS" || d.code === "PRIMITIVE_DRESSING_SPAM")
          .every((d) => d.severity === "warning" && d.classification === "diagnostic_telemetry"),
      ).toBe(true);
    }

    // 2. Matching stylized prompts/presets also downgrade to warning/diagnostic telemetry.
    for (const prompt of [
      "体素风方块沙盒建造游戏",
      "极简几何纪念碑谷风格3D解谜",
      "霓虹矢量线框街机飞行射击",
      "赛璐璐卡通渲染风格动作冒险",
      "stylized-unlit minimalist world",
    ]) {
      expect(resolveStylizedSceneAuditStyle(undefined, "standard-pbr", undefined, { prompt })).toBeDefined();
      const summary = summarizeSceneAudits(
        [{ ...stylizedBase, viewportId: "desktop" }],
        "standard-pbr",
        { lighting: "daylight", setting: "land" },
        { prompt },
      );
      expect(summary.passed, `prompt=${prompt}`).toBe(true);
      expect(summary.blockingDefectCodes, `prompt=${prompt}`).toEqual([]);
    }

    // 3. Negated style prompt ("不要体素，不要卡通") does NOT falsely grant stylized exemption.
    expect(
      resolveStylizedSceneAuditStyle(undefined, "standard-pbr", undefined, {
        prompt: "写实公路赛车，不要体素，不要卡通，no minimalist",
      }),
    ).toBeUndefined();
    const nonStylized = summarizeSceneAudits(
      [{ ...stylizedBase, viewportId: "desktop" }],
      "standard-pbr",
      { lighting: "daylight", setting: "land" },
      { prompt: "写实公路赛车，不要体素，不要卡通" },
    );
    expect(nonStylized.passed).toBe(false);
    expect(nonStylized.blockingDefectCodes).toEqual(
      expect.arrayContaining(["UNLIT_WORLD_MATERIALS", "PRIMITIVE_DRESSING_SPAM"]),
    );

    // 4. Fatal bad-frame defects STILL strictly block even when stylized exemption is active!
    const occludedVoxel = summarizeSceneAudits(
      [{ ...stylizedBase, artStyle: "voxel", heroOcclusionRatio: 1.0, viewportId: "desktop" }],
      "standard-pbr",
      { lighting: "daylight", setting: "land" },
    );
    expect(occludedVoxel.passed).toBe(false);
    expect(occludedVoxel.viewports[0]?.modelSurfaces).toEqual(stylizedBase.modelSurfaces);
    expect(occludedVoxel.blockingDefectCodes).toContain("HERO_OCCLUDED");

    const missingSubjectVoxel = summarizeSceneAudits(
      [{ ...stylizedBase, artStyle: "minimalist-geometric", focalGeometry: "missing", viewportId: "desktop" }],
      "standard-pbr",
      { lighting: "daylight", setting: "land" },
    );
    expect(missingSubjectVoxel.passed).toBe(false);
    expect(missingSubjectVoxel.blockingDefectCodes).toContain("HERO_OR_FLEET_COHESION");

    const allBlackStylized = summarizeSceneAudits(
      [{ ...stylizedBase, artStyle: "neon-vector", worldLuminanceSpreadP95P10: 0, viewportId: "desktop" }],
      "standard-pbr",
      { lighting: "daylight", setting: "land" },
    );
    expect(allBlackStylized.passed).toBe(false);
    expect(allBlackStylized.blockingDefectCodes).toContain("LOW_WORLD_CONTRAST");

    expect(normalizeSceneAuditArtStyle("voxel-art")).toBe("voxel");
    expect(normalizeSceneAuditArtStyle("monument-valley")).toBe("minimalist-geometric");
    expect(normalizeSceneAuditArtStyle("tron")).toBe("neon-vector");
    expect(normalizeSceneAuditArtStyle("toon")).toBe("cel-cartoon");
    expect(normalizeSceneAuditArtStyle("flat-unlit")).toBe("stylized-unlit");

    // 5. ModelSurfaceEvidenceSchema enforces bounds range and max-12 cardinality.
    expect(ModelSurfaceEvidenceSchema.safeParse([
      { ...stylizedBase.modelSurfaces![0]!, bounds: [-0.1, 0, 1, 1] },
    ]).success).toBe(false);
    expect(ModelSurfaceEvidenceSchema.safeParse(
      Array.from({ length: 13 }, () => stylizedBase.modelSurfaces![0]!),
    ).success).toBe(false);
  });
});
