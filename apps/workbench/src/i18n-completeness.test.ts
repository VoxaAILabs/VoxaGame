import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatProviderAutoSummary,
  formatUnreadableSecretBadgeLabel,
  formatUnreadableSecretHint,
  formatUnreadableSecretShortStatus,
  getCuratedSpeechVoicePresets,
} from "./ai-config.js";
import { validateComposerAttachment } from "./composer-attachments.js";
import { evidenceFrameLabel, summarizeRevisionEvidence } from "./evidence.js";
import { formatRunTraceHeadline, resolveVerifyPillState } from "./stream-view.js";
import {
  I18N_DICTIONARIES,
  createWorkbenchI18n,
  type I18nKey,
} from "./i18n.js";
import {
  getActiveWorkbenchLocale,
  setActiveWorkbenchLocale,
  tr,
} from "./i18n/runtime-locale.js";
import {
  formatActiveAssetJobLabel,
  formatDeepCreationModeLabel,
  formatDeepStageElapsed,
  formatDeepStageStepLabel,
  formatDeepStageUnmetHint,
  formatLivePreviewBadgeLabel,
  formatModel3dMetrics,
} from "./live-growth/live-growth-state.js";
import { formatLanExpiryLabel } from "./preview-stage.js";
import { formatBlankStageCreatingPhase } from "./projects-workspace.js";
import { resolveCreatingStageState } from "./stage/creating-terrain-canvas.js";
import { formatRollbackTiming } from "./rollback-feedback.js";
import { formatQualificationStatusZh } from "./studio-ux/qualification-badge.js";
import {
  SFX_STUDIO_PRESETS,
  getSfxPresetLabel,
} from "./workshop-helpers.js";
import { formatModel3dPendingTaskTitle, formatWorkshopAudioNoticeCopy } from "./workshop/media-tasks-and-ai-gen.js";
import {
  formatLocal3dError,
  formatLocal3dLocalityNote,
  formatLocal3dPreviewHeadSubtitle,
  formatLocal3dReasonCode,
  formatLocal3dStage,
  getLocal3dEngineCopy,
} from "./workshop/local-3d.js";
import {
  classifyTurnTermination,
  formatTurnTerminationCopy,
  projectAudioRuntimeEventNotice,
  projectWorkbenchTurnAudioNotice,
} from "./turns.js";
import { mediaOperationStatus } from "./workshop/types.js";

const CJK_RE = /[\u4e00-\u9fff]/;
const PLACEHOLDER_RE = /\{([a-zA-Z0-9_]+)\}/g;

// Explicit language selector self-name ("简体中文") is intentionally in Chinese
// so users in English mode can always recognize and switch back to Chinese.
const ALLOWED_CJK_EN_KEYS = new Set<string>(["settings.languageZh"]);

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!).sort();
}

describe("App-wide i18n completeness regression gate", () => {
  afterEach(() => {
    setActiveWorkbenchLocale("zh-CN");
  });

  it("keeps zh-CN and en-US dictionaries aligned with 0 accidental Chinese in en-US", () => {
    const zh = I18N_DICTIONARIES["zh-CN"] as Record<string, string>;
    const en = I18N_DICTIONARIES["en-US"] as Record<string, string>;

    const zhKeys = Object.keys(zh).sort();
    const enKeys = Object.keys(en).sort();
    expect(enKeys).toEqual(zhKeys);

    const leakedEnKeys: Array<{ key: string; value: string }> = [];
    const placeholderMismatches: Array<{ key: string; zh: string[]; en: string[] }> = [];

    for (const key of zhKeys) {
      const zhVal = zh[key]!;
      const enVal = en[key]!;
      expect(enVal.trim().length, `Empty en-US translation for ${key}`).toBeGreaterThan(0);

      if (!ALLOWED_CJK_EN_KEYS.has(key) && CJK_RE.test(enVal)) {
        leakedEnKeys.push({ key, value: enVal });
      }
      const zhPh = extractPlaceholders(zhVal);
      const enPh = extractPlaceholders(enVal);
      if (zhPh.join(",") !== enPh.join(",")) {
        placeholderMismatches.push({ key, zh: zhPh, en: enPh });
      }
    }

    expect(leakedEnKeys).toEqual([]);
    expect(placeholderMismatches).toEqual([]);
  });

  it("never promises to keep playable content without a version-bound stop receipt", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const dict = I18N_DICTIONARIES[locale];
      expect(dict["deepStage.stopRefining"] + dict["deepStage.toastStopped"]).not.toMatch(/保留|可玩|keep|preserv|playable/i);
      expect(dict["deepStage.stopSaved"]).toContain("v{revision}");
      expect(dict["deepStage.toastStoppedSaved"]).toContain("v{revision}");
      expect(dict["stage.hudHintDefault"]).not.toMatch(/WASD/i);
    }
  });

  it("ensures every HTML partial has valid data-i18n* keys and 0 Chinese leaks after en-US translation", () => {
    const srcDir = path.dirname(fileURLToPath(import.meta.url));
    const partialsDir = path.join(srcDir, "partials");
    const htmlFiles: Array<{ name: string; fullPath: string }> = [
      { name: "index.html", fullPath: path.join(srcDir, "index.html") },
      ...fs
        .readdirSync(partialsDir)
        .filter((f) => f.endsWith(".html"))
        .sort()
        .map((f) => ({ name: f, fullPath: path.join(partialsDir, f) })),
    ];

    const en = I18N_DICTIONARIES["en-US"] as Record<string, string>;
    const invalidKeys: Array<{ file: string; attr: string; key: string }> = [];
    const untranslatedLeaks: Array<{ file: string; kind: string; snippet: string }> = [];

    for (const { name, fullPath } of htmlFiles) {
      const raw = fs.readFileSync(fullPath, "utf8");
      const cleaned = raw
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<script[\s\S]*?<\/script>/gi, "")
        .replace(/<style[\s\S]*?<\/style>/gi, "");

      // 1. Validate every data-i18n* key exists in en-US dictionary
      const keyAttrRe = /\b(data-i18n(?:-[a-z-]+)?|data-blank-idea-key)="([^"]+)"/g;
      for (const m of cleaned.matchAll(keyAttrRe)) {
        const attr = m[1]!;
        const key = m[2]!;
        if (!(key in en)) {
          invalidKeys.push({ file: name, attr, key });
        }
      }

      // 2. Check every opening tag's user-facing attributes
      const tagRe = /<([a-zA-Z0-9-]+)([^>]*)>/g;
      const attrMap: ReadonlyArray<readonly [string, string]> = [
        ["title", "data-i18n-title"],
        ["placeholder", "data-i18n-placeholder"],
        ["aria-label", "data-i18n-aria-label"],
        ["label", "data-i18n-label"],
        ["alt", "data-i18n-alt"],
      ];
      for (const m of cleaned.matchAll(tagRe)) {
        const attrs = m[2] ?? "";
        for (const [attr, i18nAttr] of attrMap) {
          const valMatch = new RegExp(`(?:^|\\s)${attr}="([^"]*)"`).exec(attrs);
          if (!valMatch) continue;
          const val = valMatch[1]!;
          if (!CJK_RE.test(val)) continue;
          const keyMatch = new RegExp(`(?:^|\\s)${i18nAttr}="([^"]*)"`).exec(attrs);
          if (!keyMatch) {
            untranslatedLeaks.push({ file: name, kind: `attr:${attr}`, snippet: val.slice(0, 80) });
          } else {
            const translated = en[keyMatch[1]!] ?? "";
            if (!ALLOWED_CJK_EN_KEYS.has(keyMatch[1]!) && CJK_RE.test(translated)) {
              untranslatedLeaks.push({ file: name, kind: `en-attr:${attr}`, snippet: translated.slice(0, 80) });
            }
          }
        }
      }

      // 3. Check text nodes directly inside elements: strip tags that carry data-i18n="..."
      //    (simulating applyToDom replacing their textContent with en-US).
      const simulatedEn = cleaned.replace(
        /<([a-zA-Z0-9-]+)([^>]*\bdata-i18n="([^"]+)"[^>]*)>([^<]*)<\/\1>/g,
        (_full, tag: string, attrs: string, key: string) => {
          const translated = en[key] ?? "";
          return `<${tag}${attrs}>${translated}</${tag}>`;
        },
      );
      // Remove allowed language self-name option ("简体中文")
      const withoutLangSelfName = simulatedEn.replace(
        /<option\b[^>]*value="zh-CN"[^>]*>[^<]*<\/option>/g,
        "",
      );
      const textOnly = withoutLangSelfName.replace(/<[^>]+>/g, "\n");
      for (const line of textOnly.split("\n")) {
        const trimmed = line.trim();
        if (trimmed && CJK_RE.test(trimmed)) {
          untranslatedLeaks.push({ file: name, kind: "text", snippet: trimmed.slice(0, 80) });
        }
      }
    }

    expect(invalidKeys).toEqual([]);
    expect(untranslatedLeaks).toEqual([]);
  });

  it("switches runtime UI helpers cleanly between en-US (0 Chinese) and zh-CN", () => {
    const i18n = createWorkbenchI18n({ storage: null, navigatorLanguage: "en-US" });
    expect(i18n.getLocale()).toBe("en-US");
    setActiveWorkbenchLocale("en-US");
    expect(getActiveWorkbenchLocale()).toBe("en-US");

    const v2Base = {
      evidenceId: "ev-i18n",
      artifactDigestHex: "a".repeat(64),
      testSuiteVersion: "1.1.0",
      seed: 1,
      startSceneId: "main",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "gameplay_verified" as const,
      promotable: true,
      visualGateMode: "visual-review-v2" as const,
      playabilityStatus: "verified" as const,
      environments: [
        {
          browserName: "chromium",
          browserVersion: "156.0",
          gpuBackend: "ANGLE Metal",
          renderMode: "hardware" as const,
          webgl2Available: true,
          viewportId: "desktop" as const,
          viewportWidth: 1280,
          viewportHeight: 720,
        },
        {
          browserName: "chromium",
          browserVersion: "156.0",
          gpuBackend: "ANGLE Metal",
          renderMode: "hardware" as const,
          webgl2Available: true,
          viewportId: "mobile" as const,
          viewportWidth: 390,
          viewportHeight: 844,
        },
      ],
      assertions: [],
      contactSheetPaths: [],
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 100,
      createdAt: "2026-12-14T00:00:00.000Z",
    };
    const revStub = {
      evidenceId: "ev-i18n",
      verificationTrack: "full_gate" as const,
      needsFullShipCheck: false,
    };

    const invalidAtt = validateComposerAttachment(null);
    const samples = [
      tr("中文测试", "English Test"),
      getSfxPresetLabel(SFX_STUDIO_PRESETS[0]!),
      evidenceFrameLabel("desktop-action.png"),
      summarizeRevisionEvidence(undefined).label,
      summarizeRevisionEvidence({ ...v2Base, visualDeliveryStatus: "pending_visual_review" }).label,
      summarizeRevisionEvidence({ ...v2Base, visualDeliveryStatus: "visual_passed" }).label,
      summarizeRevisionEvidence({ ...v2Base, visualDeliveryStatus: "visual_needs_refinement" }).label,
      summarizeRevisionEvidence({
        ...v2Base,
        visualDeliveryStatus: "visual_passed",
        visualCriticVerdict: {
          reviewVersion: 1 as const,
          artifactDigestHex: v2Base.artifactDigestHex,
          evidenceManifestHash: "b".repeat(64),
          reviewerModelId: "blind-critic-v1",
          blindIsolationVerified: true,
          dimensionScores: [{ dimension: "composition_spatial_depth" as const, score: 84, rationale: "Clean." }],
          overallScore: 84,
          minCriticalScore: 84,
          defects: [],
          unmetUserRequirements: [],
          confidence: 0.9,
          decision: "visual_passed" as const,
          reviewedAtIso: "2026-12-14T00:00:00.000Z",
        },
      }).label,
      summarizeRevisionEvidence({
        ...v2Base,
        visualDeliveryStatus: "visual_needs_refinement",
        visualCriticVerdict: {
          reviewVersion: 1 as const,
          artifactDigestHex: v2Base.artifactDigestHex,
          evidenceManifestHash: "b".repeat(64),
          reviewerModelId: "blind-critic-v1",
          blindIsolationVerified: true,
          dimensionScores: [{ dimension: "lighting_pbr_reflections" as const, score: 64, rationale: "Flat puddles." }],
          overallScore: 68,
          minCriticalScore: 64,
          defects: [
            {
              defectId: "def-i18n-1",
              severity: "blocker" as const,
              dimension: "lighting_pbr_reflections" as const,
              frameIds: ["Frame 1"],
              regionHint: "Wet road",
              observedProblem: "Missing reflections",
              targetSlotOrModule: "src/render/wet-road.ts",
              reproducibleCheck: "Inspect main straight",
            },
          ],
          unmetUserRequirements: [],
          confidence: 0.9,
          decision: "needs_targeted_refinement" as const,
          reviewedAtIso: "2026-12-14T00:00:00.000Z",
        },
      }).label,
      summarizeRevisionEvidence({ ...v2Base, visualGateMode: "legacy-proxy", visualDeliveryStatus: "legacy_proxy_only" }).label,
      resolveVerifyPillState(revStub, { revision: { revision: 1 }, evidence: { ...v2Base, visualDeliveryStatus: "pending_visual_review" }, frames: [] } as never).label,
      resolveVerifyPillState(revStub, { revision: { revision: 1 }, evidence: { ...v2Base, visualDeliveryStatus: "visual_passed" }, frames: [] } as never).label,
      resolveVerifyPillState(revStub, { revision: { revision: 1 }, evidence: { ...v2Base, visualDeliveryStatus: "visual_needs_refinement" }, frames: [] } as never).label,
      resolveVerifyPillState(revStub, { revision: { revision: 1 }, evidence: { ...v2Base, visualGateMode: "legacy-proxy", visualDeliveryStatus: "legacy_proxy_only" }, frames: [] } as never).label,
      formatModel3dMetrics({ triangles: 1200, meshes: 3, animations: 1, bytes: 1024 }),
      formatDeepStageElapsed(125_000),
      formatDeepCreationModeLabel("fast-prototype"),
      formatDeepCreationModeLabel("auto-refine"),
      formatDeepCreationModeLabel("deep-aaa"),
      formatDeepStageStepLabel("bootstrap-playable", "completed"),
      formatDeepStageStepLabel("asset-production", "running", { activeAssetLabels: ["主车模型 LOD0"] }),
      formatDeepStageStepLabel("visual-critic", "running"),
      formatDeepStageStepLabel("targeted-refinement", "running", { round: 1, maxRounds: 3 }),
      formatDeepStageStepLabel("final-ship-gate", "running"),
      formatActiveAssetJobLabel({ slotId: "hero-sports-car-lod0", track: "blender-managed", label: "主车模型 LOD0" }),
      formatDeepStageUnmetHint(["hero-sports-car-lod0: Blender unavailable on host"]) ?? "",
      formatDeepStageUnmetHint(["主车产物尚未生成"]) ?? "",
      formatLivePreviewBadgeLabel("✨ 游戏已启动 · 可查看"),
      formatLivePreviewBadgeLabel("✨ 实机试玩通过 · 可试玩", { verified: true }),
      formatLivePreviewBadgeLabel("✨ 新 3D 模型已生成 · 可查看", { stageKind: "model3d" }),
      formatLivePreviewBadgeLabel("✨ 新特效已生成 · 可查看"),
      formatBlankStageCreatingPhase("准备更新"),
      formatBlankStageCreatingPhase("打包游戏"),
      formatBlankStageCreatingPhase("自动试玩检查"),
      ...(["准备更新", "生成贴图", "打包游戏", "自动试玩检查"] as const).flatMap((phase) => {
        const p = resolveCreatingStageState({
          engineId: "three-3d",
          activeTurnPhase: phase,
          liveTimeline: [
            { id: "t-1", kind: "tool", label: "修改代码", target: "src/main.ts", status: "running", startedAtMs: 0 },
          ],
          liveStatusMessage: "正在构建可玩草稿…",
        });
        return [p.hudDomain, p.hudStepText, p.stateShort, p.tickerTag, p.tickerText, ...p.steps.map((s) => s.label)];
      }),
      formatLanExpiryLabel(undefined),
      formatRollbackTiming({ sqlCommitMs: 5, totalMs: 25 }, 42),
      formatQualificationStatusZh("engineering_runnable", "passed").label,
      formatQualificationStatusZh("target_device_budget", "unverified_on_target_device").label,
      invalidAtt.ok ? "" : invalidAtt.reason,
      i18n.t("settings.title" as I18nKey),
      i18n.t("stage.tabTuning" as I18nKey),
      mediaOperationStatus({ outcome: "pending", phase: "generating_reference", stageMessage: "正在生成 3D 概念参考图…" }),
      mediaOperationStatus({ outcome: "pending", phase: "generating", stageMessage: "正在基于参考图调用 Voxa3D 生成 3D 模型 (40%)", progressPct: 40 }),
      mediaOperationStatus({ outcome: "pending", phase: "remeshing", stageMessage: "正在优化模型面数" }),
      mediaOperationStatus({ outcome: "pending", phase: "rigging", stageMessage: "正在自动绑定骨骼" }),
      mediaOperationStatus({ outcome: "pending", phase: "animating", stageMessage: "正在生成角色动作" }),
      formatModel3dPendingTaskTitle("3D model", "Toy Kart", "正在生成 3D 概念参考图…", null),
      formatModel3dPendingTaskTitle("3D model", "Toy Kart", "正在基于参考图调用 Voxa3D 生成 3D 模型", 55),
      getLocal3dEngineCopy().localTitle,
      getLocal3dEngineCopy().localSubtitle,
      getLocal3dEngineCopy().cloudSubtitle,
      getLocal3dEngineCopy().cloudUpsell,
      getLocal3dEngineCopy().characterStaticNote,
      getLocal3dEngineCopy().imageUnsupportedNote,
      formatLocal3dReasonCode("no_blender"),
      formatLocal3dReasonCode("sandbox_unverified"),
      formatLocal3dLocalityNote({ activeModelLabel: "Claude", modelDataLocality: "remote" }),
      formatLocal3dStage("running_blender"),
      formatLocal3dPreviewHeadSubtitle("character", false),
      formatLocal3dError("LOCAL_3D_CAS_CONFLICT"),
      formatLocal3dError("PROJECT_BUSY"),
      formatLocal3dError("SANDBOX_REJECTED"),
      formatLocal3dError("BLENDER_FAILED"),
      formatLocal3dError("LOCAL_3D_FAILED"),
      formatLocal3dError("BLENDER_SCRIPT_REPAIR_EXHAUSTED", {
        diagnosticId: "l3d_a1b2c3d4",
        stage: "blender_exec",
        reasonCode: "BLENDER_EXIT_NONZERO",
        ruleId: "deprecated_use_auto_smooth",
        exceptionType: "AttributeError",
        lineNumber: 4,
      }),
      formatLocal3dError("MISSING_UV", {
        diagnosticId: "l3d_b2c3d4e5",
        stage: "pbr_bake",
        reasonCode: "MISSING_UV",
        ruleId: "missing_uv",
      }),
      formatLocal3dError("MISSING_PRESERVED_NODE", {
        diagnosticId: "l3d_c3d4e5f6",
        stage: "lod_optimize",
        reasonCode: "MISSING_PRESERVED_NODE",
        ruleId: "missing_preserved_node",
      }),
      formatLocal3dError("MAX_OUTPUT_BYTES_EXCEEDED", {
        diagnosticId: "l3d_d4e5f607",
        stage: "lod_optimize",
        reasonCode: "MAX_OUTPUT_BYTES_EXCEEDED",
        ruleId: "output_bytes_exceeded",
      }),
      formatLocal3dError("SANDBOX_REJECTED", {
        diagnosticId: "l3d_e5f60718",
        stage: "blender_exec",
        reasonCode: "SANDBOX_VIOLATION",
        ruleId: "ast_forbidden_attr_link",
      }),
      formatLocal3dError("LOCAL_3D_FAILED", {
        diagnosticId: "l3d_f6071829",
        stage: "output_scan",
        reasonCode: "LOCAL_3D_FAILED",
      }),
      formatUnreadableSecretBadgeLabel(),
      formatUnreadableSecretShortStatus(),
      formatUnreadableSecretHint(),
      formatProviderAutoSummary({ id: "elevenlabs", capabilities: ["speech", "sfx", "music"] }),
      formatProviderAutoSummary({ id: "voxa3d", capabilities: ["model3d"] }),
      formatProviderAutoSummary({ id: "openai", capabilities: ["llm", "image", "speech"] }),
      formatProviderAutoSummary({ id: "minimax", capabilities: ["speech", "music"] }),
      ...getCuratedSpeechVoicePresets("elevenlabs-tts").map((v) => v.label),
      ...getCuratedSpeechVoicePresets("gemini-tts").map((v) => v.label),
      ...getCuratedSpeechVoicePresets("openai-speech").map((v) => v.label),
      ...getCuratedSpeechVoicePresets("minimax-tts").map((v) => v.label),
      formatWorkshopAudioNoticeCopy({
        kind: "music",
        outcome: "failed",
        providerId: "elevenlabs",
        httpStatus: 402,
        providerErrorCode: "subscription_required",
        providerErrorCategory: "auth_or_plan",
        userNotice: "当前 ElevenLabs 套餐不支持音乐生成，可升级订阅套餐，或选择「试用内置音乐」。",
      }),
      formatWorkshopAudioNoticeCopy({
        kind: "music",
        outcome: "failed",
        providerId: "elevenlabs",
        httpStatus: 402,
        providerErrorCategory: "payment_unknown",
      }),
      formatWorkshopAudioNoticeCopy({
        kind: "music",
        outcome: "failed",
        providerId: "elevenlabs",
        httpStatus: 401,
        providerErrorCategory: "auth_or_plan",
      }),
      projectWorkbenchTurnAudioNotice({
        projectSessionId: "sess-i18n",
        kind: "music",
        operationId: "op-i18n-402",
        outcome: "failed",
        provider: "elevenlabs",
        model: "music_v2_5",
        httpStatus: 402,
        providerErrorCode: "subscription_required",
        providerErrorCategory: "auth_or_plan",
      }).message,
      formatRunTraceHeadline("done", 3),
      formatRunTraceHeadline("error", 3, "Playtest"),
      formatRunTraceHeadline("cancelled", 3),
      formatRunTraceHeadline("limit_reached", 3),
      ...[
        formatTurnTerminationCopy({
          classification: { kind: "budget_limit", budgetKind: "stage" },
          hasResumableCandidate: true,
          isBlankPreV1Turn: true,
          hasCurrentPreview: false,
        }),
        formatTurnTerminationCopy({
          classification: { kind: "budget_limit", budgetKind: "stage" },
          hasResumableCandidate: false,
          isBlankPreV1Turn: false,
          hasCurrentPreview: true,
        }),
        formatTurnTerminationCopy({
          classification: { kind: "budget_limit", budgetKind: "cost" },
          hasResumableCandidate: true,
          isBlankPreV1Turn: false,
          hasCurrentPreview: true,
        }),
        formatTurnTerminationCopy({
          classification: { kind: "budget_limit", budgetKind: "cost" },
          hasResumableCandidate: false,
          isBlankPreV1Turn: true,
          hasCurrentPreview: false,
        }),
        formatTurnTerminationCopy({
          classification: { kind: "user_cancelled" },
          hasResumableCandidate: true,
          isBlankPreV1Turn: false,
          hasCurrentPreview: true,
        }),
        formatTurnTerminationCopy({
          classification: { kind: "user_cancelled" },
          hasResumableCandidate: false,
          isBlankPreV1Turn: true,
          hasCurrentPreview: false,
        }),
      ].flatMap((item) => [item.text, item.subtext ?? "", item.actionLabel ?? "", item.secondaryActionLabel].filter(Boolean)),
      projectAudioRuntimeEventNotice({
        projectSessionId: "sess-i18n",
        kind: "music",
        state: "failed",
        operationId: "op-i18n-rt-402",
        summary: "当前 ElevenLabs 套餐不支持音乐生成，可升级订阅套餐，或选择「连续氛围声」/「试用内置音乐」。",
      }).message,
    ];

    for (const sample of samples) {
      expect(sample.length).toBeGreaterThan(0);
      expect(CJK_RE.test(sample), `Unexpected Chinese in en-US output: "${sample}"`).toBe(false);
    }

    setActiveWorkbenchLocale("zh-CN");
    expect(classifyTurnTermination({ errorCode: "TIME_BUDGET_EXHAUSTED", errorMessage: "Creation deadline exceeded" })).toEqual({
      kind: "budget_limit",
      budgetKind: "stage",
    });
    expect(formatRunTraceHeadline("limit_reached", 3)).toBe("执行过程（已达阶段限制）");
    expect(formatRunTraceHeadline("cancelled", 3)).toBe("执行过程（已取消）");
    expect(tr("中文测试", "English Test")).toBe("中文测试");
    expect(getSfxPresetLabel(SFX_STUDIO_PRESETS[0]!)).toBe("跳跃");
    expect(mediaOperationStatus({ outcome: "pending", phase: "generating_reference" })).toContain("正在生成 3D 概念参考图");
    expect(formatModel3dPendingTaskTitle("3D 模型", "卡丁车", "正在基于参考图调用 Voxa3D 生成 3D 模型", 60)).toContain("正在基于参考图生成 3D");
    expect(formatUnreadableSecretBadgeLabel()).toBe("需重新保存 Key");
    expect(formatUnreadableSecretShortStatus()).toBe("需重新保存");
    expect(formatUnreadableSecretHint()).toContain("系统钥匙串");
  });
});
