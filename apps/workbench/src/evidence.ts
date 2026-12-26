import {
  collectUiCraftFindings,
  evaluateVisualCriticGate,
  hasCompleteFightingUiCraftFrames,
  resolveCanonicalUiCraftReport,
  resolvePlayabilityStatus,
  resolveVisualDeliveryStatus,
  resolveVisualGateMode,
  type UiCraftFindingCode,
  type VisualCriticDefect,
  type VisualCriticDimensionId,
  type VisualCriticVerdict,
  type VisualGateMode,
  type VisualReviewStatus,
} from "@pressmake/protocol";
import { getActiveWorkbenchLocale, tr } from "./i18n/runtime-locale.js";
import type { RevisionEvidenceResponse } from "./types.js";

export const MAX_EVIDENCE_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_EVIDENCE_CACHE_ENTRIES = 16;
const QUALITY_CHECK_LABELS: Record<NonNullable<RevisionEvidenceResponse["evidence"]["qualityAssessment"]>["checks"][number]["id"], [string, string]> = {
  visual_non_graybox_variance: ["实玩画面与动作", "Live gameplay visuals & motion"],
  visual_craft_pipeline: ["3D 材质、灯光与后期", "3D materials, lighting & post-FX"],
  visual_scene_craft_audit: ["操作时的真实场景", "Live interactive scene craft"],
  runtime_backend_verified: ["硬件渲染", "Hardware rendering"],
  actor_animation_and_contact: ["角色动画与接触", "Character animation & contact"],
  surface_feedback_and_trails: ["地面痕迹与反馈", "Surface feedback & trails"],
  audio_responsiveness: ["交互音效", "Interactive audio"],
  tuning_slider_sensitivity: ["手感参数的实际变化", "Tuning slider responsiveness"],
};

function getQualityCheckLabel(
  id: NonNullable<RevisionEvidenceResponse["evidence"]["qualityAssessment"]>["checks"][number]["id"],
  fallback: string,
): string {
  const pair = QUALITY_CHECK_LABELS[id];
  return pair ? tr(pair[0], pair[1]) : fallback;
}

const UI_CRAFT_FINDING_LABELS: Record<UiCraftFindingCode, [string, string]> = {
  GAME_CONTROL_EMOJI: ["控件使用了 Emoji 图标", "Controls use emoji icons"],
  GENERIC_PRIMARY_CHROME: ["主操作按钮样式过于通用", "Primary button styling is too generic"],
  IN_GAME_SAAS_CARD_SLOP: ["游戏内卡片呈廉价 SaaS 灰框风格", "In-game card uses generic SaaS gray box styling"],
  TITLE_FIGHTER_OCCLUSION: ["标题界面遮挡了角色", "Title screen occludes the character"],
  FIGHTER_HUD_RESPONSE_MISSING: ["血条受击反馈缺失", "Health bar hit feedback missing"],
  HUMANOID_ACTION_UNRIGGED: ["角色缺少骨骼动作驱动", "Character lacks skeletal animation rig"],
  ROUND_TIMER_OFF_CENTER: ["桌面端回合计时器未居中", "Desktop round timer is off-center"],
  PORTRAIT_FIGHTER_TOO_SMALL: ["竖屏角色可视高度过小", "Portrait character height is too small"],
  FIRST_ACTION_HINT_OVERLAPS_FOCUS: ["首操作提示遮挡角色焦点", "First-action hint overlaps character focus"],
};

function getUiCraftFindingLabel(code: UiCraftFindingCode): string {
  const pair = UI_CRAFT_FINDING_LABELS[code];
  return pair ? tr(pair[0], pair[1]) : code;
}

export interface VisualCriticDefectItem {
  readonly regionHint: string;
  readonly observedProblem: string;
  readonly severity: VisualCriticDefect["severity"];
}

export interface SummarizeRevisionEvidenceOptions {
  readonly refinementRound?: number;
  readonly maxRefinementRounds?: number;
}

export interface RevisionEvidenceSummary {
  label: string;
  qualityGaps: string[];
  uiCraftStatus?: "pass" | "fix_first" | "missing" | "advisory";
  uiCraftFindings?: string[];
  visualGateMode?: VisualGateMode;
  visualDeliveryStatus?: VisualReviewStatus;
  visualDefectSummary?: string[];
  visualCriticScore?: number;
  visualCriticDefects?: VisualCriticDefectItem[];
  visualCriticRound?: { readonly round: number; readonly maxRounds: number };
}

const CRITIC_DEFECT_PRIORITY: Record<VisualCriticDefect["severity"], number> = {
  blocker: 3,
  major: 2,
  minor: 1,
};

const CRITIC_CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/;

const CRITIC_DIMENSION_EN_LABELS: Record<VisualCriticDimensionId, string> = {
  composition_spatial_depth: "Composition & spatial depth",
  geometry_proportion: "Geometry & proportion",
  lighting_pbr_reflections: "Lighting, PBR & reflections",
  atmosphere_color_cohesion: "Atmosphere & color cohesion",
  motion_camera_craft: "Motion & camera craft",
  gameplay_readability: "Gameplay readability",
};

const CRITIC_SEVERITY_EN_LABELS: Record<VisualCriticDefect["severity"], string> = {
  blocker: "Blocker",
  major: "Major",
  minor: "Minor",
};

function sanitizeSlotHintForEn(rawSlot: string | undefined): string | undefined {
  const trimmed = rawSlot?.trim();
  if (!trimmed || CRITIC_CJK_RE.test(trimmed)) return undefined;
  const cleaned = trimmed.replace(/^.*?([^/\\]+)$/, "$1").slice(0, 64);
  return cleaned && !CRITIC_CJK_RE.test(cleaned) ? cleaned : undefined;
}

export function formatCriticDefectForActiveLocale(
  defect: VisualCriticDefect,
): VisualCriticDefectItem {
  const rawRegion = defect.regionHint.trim();
  const rawProblem = defect.observedProblem.trim();
  if (getActiveWorkbenchLocale() !== "en-US") {
    return {
      regionHint: rawRegion,
      observedProblem: rawProblem,
      severity: defect.severity,
    };
  }
  const dimLabel = CRITIC_DIMENSION_EN_LABELS[defect.dimension] ?? "Visual craft";
  const severityLabel = CRITIC_SEVERITY_EN_LABELS[defect.severity] ?? "Major";
  const safeSlot = sanitizeSlotHintForEn(defect.targetSlotOrModule);
  const regionHint = CRITIC_CJK_RE.test(rawRegion)
    ? (safeSlot ? `${dimLabel} (${safeSlot})` : dimLabel)
    : rawRegion;
  const observedProblem = CRITIC_CJK_RE.test(rawProblem)
    ? `${severityLabel} issue in ${dimLabel}${safeSlot ? ` [${safeSlot}]` : ""}`
    : rawProblem;
  return {
    regionHint,
    observedProblem,
    severity: defect.severity,
  };
}

function sanitizeDynamicVisualTextForActiveLocale(
  text: string,
  enFallback: string,
): string {
  const trimmed = text.trim();
  if (getActiveWorkbenchLocale() === "en-US" && CRITIC_CJK_RE.test(trimmed)) {
    return enFallback;
  }
  return trimmed;
}

function selectTopCriticDefectsForDisplay(
  verdict: VisualCriticVerdict,
): VisualCriticDefectItem[] {
  return [...verdict.defects]
    .sort((a, b) => CRITIC_DEFECT_PRIORITY[b.severity] - CRITIC_DEFECT_PRIORITY[a.severity])
    .slice(0, 2)
    .map(formatCriticDefectForActiveLocale);
}

function formatVisualCriticRefinementLabel(
  defectCount: number,
  round: number,
  maxRounds: number,
): string {
  if (defectCount <= 0) {
    return tr(
      `待定点精修（第 ${round}/${maxRounds} 轮）`,
      `Targeted refinement needed (Round ${round}/${maxRounds})`,
    );
  }
  return tr(
    `待定点精修（${defectCount} 项缺陷 · 第 ${round}/${maxRounds} 轮）`,
    `Targeted refinement needed (${defectCount} ${defectCount === 1 ? "defect" : "defects"} · Round ${round}/${maxRounds})`,
  );
}

function extractVisualDefectSummary(
  evidence: RevisionEvidenceResponse["evidence"],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined) => {
    const cleaned = raw?.trim();
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };
  for (const issue of evidence.visualAssessment?.blockingIssues ?? []) {
    push(issue);
  }
  for (const defect of evidence.sceneAudit?.defects ?? []) {
    if (defect.severity === "blocking") {
      push(defect.message);
    }
  }
  return out.slice(0, 4);
}

function summarizeUiCraftForEvidence(
  evidence: RevisionEvidenceResponse["evidence"],
): {
  status: NonNullable<RevisionEvidenceSummary["uiCraftStatus"]>;
  blocking: boolean;
  noticeZh: string;
  gapLabels: string[];
  findings: string[];
} | undefined {
  const uiCraft = resolveCanonicalUiCraftReport(evidence);
  if (uiCraft === null) {
    return {
      status: "missing",
      blocking: true,
      noticeZh: tr("游戏界面未核验", "Game UI not verified"),
      gapLabels: [tr("界面工艺检查报告不一致", "UI craft audit report mismatch")],
      findings: [],
    };
  }
  if (!uiCraft) return undefined;
  const allFindings = collectUiCraftFindings(uiCraft);
  const blockingFindings = allFindings.filter((f) => f.severity === "blocking");
  const strictFighting = uiCraft.profile === "fighting-ui-v1";
  const isMissing = uiCraft.status !== "measured" || (
    strictFighting && uiCraft.verdict === "pass" && (
      uiCraft.artifactDigestHex !== evidence.artifactDigestHex ||
      !hasCompleteFightingUiCraftFrames(uiCraft, evidence.environments.map((env) => env.viewportId), {
        seed: evidence.seed,
        startSceneId: evidence.startSceneId,
        requireV2Measurements: uiCraft.policyVersion === "ui-craft-v2",
      })
    )
  );
  const blocking =
    uiCraft.verdict === "fix_first" ||
    (strictFighting && (isMissing || uiCraft.verdict !== "pass")) ||
    blockingFindings.some((f) => f.confidence === "confirmed");
  const status: NonNullable<RevisionEvidenceSummary["uiCraftStatus"]> =
    isMissing && blocking
      ? "missing"
      : blocking
        ? "fix_first"
        : uiCraft.verdict === "pass"
          ? "pass"
          : "advisory";
  const noticeZh = tr(
    uiCraft.noticeZh ?? (status === "missing" ? "游戏界面未核验" : "游戏界面待调整"),
    status === "missing" ? "Game UI not verified" : "Game UI needs adjustment",
  );
  const relevantFindings = blockingFindings.length > 0 ? blockingFindings : allFindings;
  const gapLabels = blocking
    ? [
        ...new Set(
          relevantFindings.map((f) => getUiCraftFindingLabel(f.code)),
        ),
      ].slice(0, 3)
    : [];
  if (blocking && gapLabels.length === 0) {
    gapLabels.push(noticeZh);
  }
  const findings = relevantFindings
    .slice(0, 4)
    .map((f) => `[${f.viewportId}/${f.phase}] ${getUiCraftFindingLabel(f.code)} (${f.target})`);
  return { status, blocking, noticeZh, gapLabels, findings };
}

/** LocalLedger.commitTemplateBaselineV1 seals a build without running a browser. */
export function isUncheckedTemplate(evidence: RevisionEvidenceResponse["evidence"]): boolean {
  return evidence.evidenceId?.startsWith("tpl-baseline-") &&
    evidence.verificationLevel === "boot_smoke_only" && evidence.needsFullShipCheck === true &&
    evidence.promotable === false && evidence.environments?.length === 1 &&
    evidence.environments[0]?.browserName === "template-baseline" && !evidence.assertions?.length &&
    !evidence.pageErrors?.length && !evidence.consoleErrors?.length;
}

/** Call after distinguishing the template seal, which deliberately has no checks. */
export function failedPlaytest(ev: RevisionEvidenceResponse["evidence"]): boolean {
  return ev.verificationLevel === "failed" || ev.promotable === false || resolvePlayabilityStatus(ev) === "failed" ||
    Boolean(ev.assertions?.some(a => a.mandatory && !a.passed) || ev.pageErrors?.length || ev.consoleErrors?.length);
}

/** Boot checks, gameplay, and measured quality are different claims. */
export function summarizeRevisionEvidence(
  evidence: RevisionEvidenceResponse["evidence"] | undefined,
  options?: SummarizeRevisionEvidenceOptions,
): RevisionEvidenceSummary {
  if (!evidence) return { label: tr("查看试玩记录", "View Playtest Log"), qualityGaps: [] };
  if (isUncheckedTemplate(evidence)) return { label: tr("未运行自动检查", "Not verified"), qualityGaps: [] };
  const uiCraft = summarizeUiCraftForEvidence(evidence);
  const uiCraftExtra = uiCraft
    ? {
        uiCraftStatus: uiCraft.status,
        ...(uiCraft.findings.length ? { uiCraftFindings: uiCraft.findings } : {}),
      }
    : {};
  if (evidence.verificationLevel === "boot_smoke_only") {
    return { label: tr("只验证了能启动", "Boot smoke test only"), qualityGaps: uiCraft?.gapLabels ?? [], ...uiCraftExtra };
  }
  if (evidence.verificationLevel !== "gameplay_verified") {
    return {
      label: tr("自动试玩未通过", "Automated playtest failed"),
      qualityGaps: uiCraft?.blocking ? uiCraft.gapLabels : [],
      ...uiCraftExtra,
    };
  }
  const visualGateMode = resolveVisualGateMode(evidence);
  const playabilityStatus = resolvePlayabilityStatus(evidence);
  const visualDeliveryStatus = resolveVisualDeliveryStatus(evidence);
  const hasExplicitLegacyMarker =
    evidence.visualGateMode === "legacy-proxy" ||
    evidence.visualDeliveryStatus === "legacy_proxy_only" ||
    Boolean(evidence.visualAssessment);

  if (visualGateMode === "visual-review-v2") {
    if (playabilityStatus === "failed") {
      return {
        label: tr("自动试玩未通过", "Automated playtest failed"),
        qualityGaps: uiCraft?.blocking ? uiCraft.gapLabels : [],
        visualGateMode,
        visualDeliveryStatus,
        ...uiCraftExtra,
      };
    }
    if (uiCraft?.blocking) {
      return {
        label: tr(`可玩通过 · ${uiCraft.noticeZh}`, `Playable · ${uiCraft.noticeZh}`),
        qualityGaps: uiCraft.gapLabels,
        visualGateMode,
        visualDeliveryStatus,
        ...uiCraftExtra,
      };
    }
    const matchedCriticVerdict =
      evidence.visualCriticVerdict &&
      evidence.visualCriticVerdict.artifactDigestHex === evidence.artifactDigestHex
        ? evidence.visualCriticVerdict
        : undefined;

    if (matchedCriticVerdict) {
      const roundedScore = Math.round(matchedCriticVerdict.overallScore);
      const gatePassed =
        matchedCriticVerdict.decision === "visual_passed" &&
        evaluateVisualCriticGate(matchedCriticVerdict).passed;

      if (gatePassed) {
        return {
          label: tr(
            `画质评审通过（${roundedScore}/100）`,
            `Visual review passed (${roundedScore}/100)`,
          ),
          qualityGaps: [],
          visualGateMode,
          visualDeliveryStatus: "visual_passed",
          visualCriticScore: roundedScore,
          ...uiCraftExtra,
        };
      }

      if (
        matchedCriticVerdict.decision === "pending_visual_review" ||
        !matchedCriticVerdict.blindIsolationVerified
      ) {
        return {
          label: tr("可玩检查通过 · 画质待评审", "Playable · Visual review pending"),
          qualityGaps: [],
          visualGateMode,
          visualDeliveryStatus: "pending_visual_review",
          ...uiCraftExtra,
        };
      }

      const maxRounds = Math.min(3, Math.max(1, Math.floor(options?.maxRefinementRounds ?? 3)));
      const round = Math.min(maxRounds, Math.max(1, Math.floor(options?.refinementRound ?? 1)));
      const topCriticDefects = selectTopCriticDefectsForDisplay(matchedCriticVerdict);
      const criticDefectLines =
        topCriticDefects.length > 0
          ? topCriticDefects.map((d) =>
              tr(`${d.regionHint}：${d.observedProblem}`, `${d.regionHint}: ${d.observedProblem}`),
            )
          : matchedCriticVerdict.unmetUserRequirements.length > 0
            ? matchedCriticVerdict.unmetUserRequirements
                .slice(0, 2)
                .map((req) =>
                  sanitizeDynamicVisualTextForActiveLocale(
                    req,
                    "Unmet visual requirement from creator brief",
                  ),
                )
            : extractVisualDefectSummary(evidence).map((item) =>
                sanitizeDynamicVisualTextForActiveLocale(
                  item,
                  "Localized visual defect requires targeted refinement",
                ),
              );
      const defectCount =
        matchedCriticVerdict.defects.length > 0
          ? matchedCriticVerdict.defects.length
          : matchedCriticVerdict.unmetUserRequirements.length;
      return {
        label: formatVisualCriticRefinementLabel(defectCount, round, maxRounds),
        qualityGaps: criticDefectLines,
        visualGateMode,
        visualDeliveryStatus: "visual_needs_refinement",
        visualCriticScore: roundedScore,
        visualCriticRound: { round, maxRounds },
        ...(topCriticDefects.length ? { visualCriticDefects: topCriticDefects } : {}),
        ...(criticDefectLines.length ? { visualDefectSummary: criticDefectLines } : {}),
        ...uiCraftExtra,
      };
    }

    if (visualDeliveryStatus === "visual_passed") {
      return {
        label: tr("可玩与画质均已通过", "Playable & Visual Verified"),
        qualityGaps: [],
        visualGateMode,
        visualDeliveryStatus,
        ...uiCraftExtra,
      };
    }
    if (visualDeliveryStatus === "visual_needs_refinement") {
      const defectSummary = extractVisualDefectSummary(evidence);
      return {
        label: tr("可玩通过 · 画质待精修", "Playable · Visual refinement needed"),
        qualityGaps: defectSummary,
        visualGateMode,
        visualDeliveryStatus,
        ...(defectSummary.length ? { visualDefectSummary: defectSummary } : {}),
        ...uiCraftExtra,
      };
    }
    return {
      label: tr("可玩检查通过 · 画质待评审", "Playable · Visual review pending"),
      qualityGaps: [],
      visualGateMode,
      visualDeliveryStatus,
      ...uiCraftExtra,
    };
  }

  const quality = evidence.qualityAssessment?.artifactDigestHex === evidence.artifactDigestHex &&
    evidence.qualityAssessment?.suiteVersion === evidence.testSuiteVersion
    ? evidence.qualityAssessment : undefined;
  if (quality?.tier === "deliverable") {
    if (uiCraft?.blocking) {
      return {
        label: tr(`玩法通过 · ${uiCraft.noticeZh}`, `Gameplay passed · ${uiCraft.noticeZh}`),
        qualityGaps: uiCraft.gapLabels,
        ...uiCraftExtra,
      };
    }
    if (hasExplicitLegacyMarker) {
      return {
        label: tr("兼容技术检查通过（历史代理）", "Legacy technical check passed"),
        qualityGaps: [],
        visualGateMode: "legacy-proxy",
        visualDeliveryStatus,
        ...uiCraftExtra,
      };
    }
    return { label: tr("玩法与自动质量检查通过", "Gameplay & technical checks passed (legacy)"), qualityGaps: [], ...uiCraftExtra };
  }
  if (!quality && hasExplicitLegacyMarker && !uiCraft?.blocking && evidence.promotable) {
    return {
      label: tr("兼容技术检查通过（历史代理）", "Legacy technical check passed"),
      qualityGaps: [],
      visualGateMode: "legacy-proxy",
      visualDeliveryStatus,
      ...uiCraftExtra,
    };
  }
  const baseQualityGaps = quality?.checks.filter(c => c.required && !c.passed).slice(0, 3)
    .map(c => getQualityCheckLabel(c.id, c.name)) ?? [];
  const mergedGaps = uiCraft?.blocking
    ? [...new Set([...baseQualityGaps, ...uiCraft.gapLabels])]
    : baseQualityGaps;
  const label =
    quality?.tier === "graybox_rejected"
      ? tr("玩法通过 · 画面检查未通过", "Gameplay passed · Visual audit failed")
      : quality?.tier === "playable_needs_polish"
        ? tr("玩法通过 · 还需打磨", "Gameplay passed · Needs polish")
        : uiCraft?.blocking
          ? tr(`玩法通过 · ${uiCraft.noticeZh}`, `Gameplay passed · ${uiCraft.noticeZh}`)
          : tr("玩法通过 · 成品质量未验收", "Gameplay passed · Quality not verified");
  return {
    label,
    qualityGaps: mergedGaps,
    ...uiCraftExtra,
  };
}

/** Keep one-click polish tied to the exact viewed revision, actual input, and missing evidence. */
export function buildPlaytestPolishPrompt(
  evidence: RevisionEvidenceResponse["evidence"],
  frames: RevisionEvidenceResponse["frames"],
): string {
  const probe = evidence.experienceProbe;
  const { qualityGaps, uiCraftStatus, uiCraftFindings } = summarizeRevisionEvidence(evidence);
  const sizes = (evidence.environments ?? []).flatMap(env => {
    const size = env.gameplayCanvasSize;
    if (!size) return [];
    const target =
      env.viewportId === "desktop"
        ? tr("桌面", "Desktop")
        : env.viewportId === "mobile-landscape"
          ? tr("横屏触屏", "Landscape Touch")
          : tr("模拟触屏", "Simulated Touch");
    return [tr(
      `${target}：实渲染 ${size.widthPx}×${size.heightPx}，画布显示 ${Math.round(size.cssWidth)}×${Math.round(size.cssHeight)} CSS 像素`,
      `${target}: rendered ${size.widthPx}×${size.heightPx}, canvas ${Math.round(size.cssWidth)}×${Math.round(size.cssHeight)} CSS px`,
    )];
  });
  const uiCraftLine = uiCraftFindings?.length
    ? tr("界面工艺检查发现：" + uiCraftFindings.join("；") + "。", "UI craft audit findings: " + uiCraftFindings.join("; ") + ".")
    : uiCraftStatus === "missing"
      ? tr(
          "界面工艺检查未完成核验，请确认标题页与游玩态控件、角色构图及受击反馈完整可见。",
          "UI craft audit is incomplete. Ensure title and in-game controls, character framing, and hit feedback are clearly visible.",
        )
      : "";
  return [
    tr(
      "请按这款游戏自己的题意，打磨当前可玩场景。附件依次是 " + frames.map(f => evidenceFrameLabel(f.name)).join("、") + "。",
      "Please polish the current playable scene according to this game's design. Attachments in order: " + frames.map(f => evidenceFrameLabel(f.name)).join(", ") + ".",
    ),
    probe
      ? tr(
          "代表动作：" + probe.action + "。预期可见结果：" + probe.expected + "。复验时尽量重放同一动作。",
          "Representative action: " + probe.action + ". Expected visible outcome: " + probe.expected + ". Replay the same action when re-verifying.",
        )
      : "",
    qualityGaps.length
      ? tr(
          "自动试玩未确认：" + qualityGaps.join("、") + "。请先区分测试没采到证据，还是实际效果不达标；不要为过检查改报分数或伪造证据。",
          "Not confirmed by automated playtest: " + qualityGaps.join(", ") + ". First check whether evidence was missing or quality fell short; never fake scores or evidence to pass checks.",
        )
      : "",
    uiCraftLine,
    sizes.length ? tr("本次试玩实际尺寸：" + sizes.join("；") + "。", "Playtest viewport sizes: " + sizes.join("; ") + ".") : "",
    tr(
      "从实玩中找出对构图、可读性或操作反馈影响最大的具体缺陷，改进后在桌面和触屏复验。保留原有规则、作者的美术方向、素材授权和可玩进度。",
      "Identify the highest-impact issues in framing, readability, or input feedback from actual play, fix them, and re-verify on desktop and touch. Preserve core rules, art direction, asset licenses, and playable progress.",
    ),
  ].filter(Boolean).join("\n");
}

function estimateEvidenceBytes(payload: RevisionEvidenceResponse): number {
  // Budget up to two bytes per JS string character, including the base64 data URLs.
  let bytes = 256 + 2 * JSON.stringify([payload.revision, payload.evidence]).length;
  for (const { name, dataUrl } of [...payload.frames, ...(payload.auditFrames ?? [])]) {
    bytes += 64 + 2 * (name.length + dataUrl.length);
  }
  return bytes;
}

function evidenceObjectUrls(payload: RevisionEvidenceResponse): Set<string> {
  return new Set([...payload.frames, ...(payload.auditFrames ?? [])]
    .map((frame) => frame.dataUrl)
    .filter((url) => url.startsWith("blob:")));
}

interface EvidenceCacheEntry {
  sessionId: string;
  revision: number;
  payload: RevisionEvidenceResponse;
  bytes: number;
}

export class RevisionEvidenceCache {
  private readonly entries = new Map<string, EvidenceCacheEntry>();
  private readonly inFlight = new Map<string, Promise<RevisionEvidenceResponse | null>>();
  private bytes = 0;

  constructor(
    private readonly onEvicted: (entries: ReadonlyArray<Pick<EvidenceCacheEntry, "sessionId" | "revision">>) => void,
    private readonly maxBytes = MAX_EVIDENCE_CACHE_BYTES,
    private readonly maxEntries = MAX_EVIDENCE_CACHE_ENTRIES,
  ) {}

  get entryCount(): number {
    return this.entries.size;
  }

  get currentBytes(): number {
    return this.bytes;
  }

  get budgetBytes(): number {
    return this.maxBytes;
  }

  get budgetEntries(): number {
    return this.maxEntries;
  }

  get(sessionId: string, revision: number): RevisionEvidenceResponse | undefined {
    const key = `${sessionId}:${revision}`;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.payload;
  }

  load(
    sessionId: string,
    revision: number,
    read: () => Promise<RevisionEvidenceResponse>,
  ): Promise<RevisionEvidenceResponse | null> {
    const key = `${sessionId}:${revision}`;
    const cached = this.get(sessionId, revision);
    if (cached) return Promise.resolve(cached);
    const inFlight = this.inFlight.get(key);
    if (inFlight) return inFlight;

    const pending = Promise.resolve().then(async () => {
      if (this.inFlight.get(key) !== pending) return null;
      const payload = await read();
      if (this.inFlight.get(key) !== pending) {
        this.revokeUnusedObjectUrls([payload]);
        return null;
      }
      const bytes = estimateEvidenceBytes(payload);
      if (bytes <= this.maxBytes && this.maxEntries > 0) {
        this.entries.set(key, { sessionId, revision, payload, bytes });
        this.bytes += bytes;
        const evicted: EvidenceCacheEntry[] = [];
        for (const [oldestKey, oldest] of this.entries) {
          if (this.bytes <= this.maxBytes && this.entries.size <= this.maxEntries) break;
          this.entries.delete(oldestKey);
          this.bytes -= oldest.bytes;
          evicted.push(oldest);
        }
        this.notifyEvicted(evicted);
      } else if (evidenceObjectUrls(payload).size > 0) {
        // A blob that cannot enter the cache has no owner to release it later.
        this.revokeUnusedObjectUrls([payload]);
        return null;
      }
      return payload;
    }).finally(() => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending);
    return pending;
  }

  invalidate(sessionId: string, revision: number): void {
    const key = sessionId + ":" + revision;
    this.inFlight.delete(key);
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    this.revokeUnusedObjectUrls([entry.payload]);
  }

  evictSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    const evicted: EvidenceCacheEntry[] = [];
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      this.entries.delete(key);
      this.bytes -= entry.bytes;
      evicted.push(entry);
    }
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(prefix)) {
        this.inFlight.delete(key);
      }
    }
    this.notifyEvicted(evicted);
  }

  clear(): void {
    const evicted = [...this.entries.values()];
    this.entries.clear();
    this.inFlight.clear();
    this.bytes = 0;
    this.revokeUnusedObjectUrls(evicted.map((entry) => entry.payload));
  }

  private notifyEvicted(evicted: readonly EvidenceCacheEntry[]): void {
    if (evicted.length === 0) return;
    try {
      this.onEvicted(evicted);
    } finally {
      this.revokeUnusedObjectUrls(evicted.map((entry) => entry.payload));
    }
  }

  private revokeUnusedObjectUrls(payloads: readonly RevisionEvidenceResponse[]): void {
    const urls = new Set(payloads.flatMap((payload) => [...evidenceObjectUrls(payload)]));
    if (urls.size === 0 || typeof URL.revokeObjectURL !== "function") return;
    for (const { payload } of this.entries.values()) {
      for (const url of evidenceObjectUrls(payload)) urls.delete(url);
    }
    for (const url of urls) URL.revokeObjectURL(url);
  }
}

export function evidenceFrameViewport(name: string): "desktop" | "mobile" | undefined {
  const match = /(?:^|[^a-z0-9])(desktop|mobile)(?=$|[^a-z0-9])/i.exec(name);
  if (match) return match[1]!.toLowerCase() === "desktop" ? "desktop" : "mobile";
  return undefined;
}

const FRAME_PHASE_LABELS: ReadonlyMap<string, [string, string]> = new Map([
  ["menu", ["菜单", "Menu"]],
  ["playing", ["游戏中", "Playing"]],
  ["input", ["输入", "Input"]],
  ["action", ["动作", "Action"]],
  ["restart", ["重开", "Restart"]],
  ["restarted", ["重开", "Restarted"]],
]);

export function evidenceFrameLabel(name: string): string {
  const stem = name.replace(/\.[^.]+$/, "");
  const viewport = evidenceFrameViewport(stem);
  const viewportLabel = viewport === "desktop" ? tr("桌面", "Desktop") : viewport === "mobile" ? tr("模拟触屏", "Touch") : undefined;
  if (viewportLabel && stem.endsWith("-before-input")) return viewportLabel + tr(" · 操作前", " · Before Input");
  for (const token of stem.toLowerCase().split(/[^a-z0-9]+/)) {
    const pair = FRAME_PHASE_LABELS.get(token);
    if (pair) {
      const phase = tr(pair[0], pair[1]);
      return viewportLabel ? `${viewportLabel} · ${phase}` : phase;
    }
  }
  return viewportLabel ?? stem;
}

/** A menu, restart or poster cannot substitute for the scene the player actually interacts with. */
export function selectPlayableEvidenceFrames(frames: RevisionEvidenceResponse["frames"]) {
  return (["desktop", "mobile"] as const).flatMap(viewport => {
    const pick = (phase: string) => frames.find(f => f.name.endsWith(viewport + "-" + phase + ".png"));
    return [pick("before-input") ?? pick("playing"), pick("action")].flatMap(f => f ? [f] : []);
  });
}

/** Distinguish the exact image scored by the 3D scene audit from an ordinary gameplay screenshot. */
export function auditedActionEvidenceFrames(evidence: RevisionEvidenceResponse) {
  return (evidence.auditFrames ?? []).flatMap(({ name, tick, dataUrl }) => {
    const viewport = evidenceFrameViewport(name);
    if (!viewport || name !== `quality-${viewport}-action.png` || !Number.isSafeInteger(tick) || tick < 0) return [];
    const vpLabel = viewport === "desktop" ? tr("桌面", "Desktop") : tr("模拟触屏", "Touch");
    return [{ dataUrl, label: vpLabel + tr(` · 3D 画面检查（第 ${tick} 帧）`, ` · 3D Visual Audit (Frame ${tick})`) }];
  });
}
