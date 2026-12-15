import {
  CreationDepthModeSchema,
  parseCreationConstraints,
  DeepCreationBudgetSchema,
  DeepCreationStageIdSchema,
  StageExecutionReceiptSchema,
  StageModelAssignmentSchema,
  StageShadowScoreRecordSchema,
  assertHonestStageReceipts,
  truncateCreationDiagnostic,
  defaultDeepCreationBudget,
  type BlenderCapabilityReport,
  type CreationDepthMode,
  type CreationJobReceipt,
  type DeepCreationBudget,
  type DeepCreationStageId,
  type DeepCreationStageStatus,
  type StageExecutionReceipt,
  type StageModelAssignment,
  type StageShadowScoreRecord,
  type VisualCriticDefect,
} from "@pressmake/protocol";

export type LocalAssetTool = "run_blender_asset_job" | "compile_environment_asset";

/** Availability and authoring scope are independent of review capabilities and effort. */
export function readyLocalAssetTools(input: {
  engineId: string;
  depthMode: CreationDepthMode;
  bootstrapBrief?: string;
  blenderCapability?: BlenderCapabilityReport | undefined;
  offlineCompiler: boolean;
  proceduralArtOnly: boolean;
}): LocalAssetTool[] {
  if (input.engineId !== "three-3d" || input.proceduralArtOnly || input.depthMode === "fast-prototype") return [];
  const blenderAllowed = !input.bootstrapBrief ||
    parseCreationConstraints(input.bootstrapBrief).blender.state !== "forbidden";
  const tools: LocalAssetTool[] = [];
  const cap = input.blenderCapability;
  if (blenderAllowed && cap?.available && cap.gltfExporterAvailable && cap.sandboxMode === "os-sandbox-verified") {
    tools.push("run_blender_asset_job");
  }
  if (input.offlineCompiler) tools.push("compile_environment_asset");
  return tools;
}

export const DEEP_CREATION_STAGE_ORDER: readonly DeepCreationStageId[] = [
  "bootstrap-playable",
  "asset-production",
  "visual-critic",
  "targeted-refinement",
  "final-ship-gate",
] as const;

export const DEFAULT_STAGE_CONTEXT_MAX_CHARS = 16_000;
export const HARD_MAX_STAGE_CONTEXT_CHARS = 32_000;
export const MAX_STAGE_TARGET_DEFECTS = 64;

const DEFECT_SEVERITY_ORDER: Record<VisualCriticDefect["severity"], number> = {
  blocker: 3,
  major: 2,
  minor: 1,
};

const DEEP_AAA_CUE_RE =
  /\b(?:aaa|photoreal(?:istic)?|open[- ]world|cinematic|ray[- ]?trac(?:ed|ing)|deep[- ]?aaa|ultra[- ]?detail)\b|3a\s*级|写实|电影级|开放世界/i;

export interface SealedArtifactSummary {
  readonly revision?: number;
  readonly artifactDigestHex?: string;
  readonly summary: string;
  readonly keyAssets?: readonly string[];
}

export interface BuildStageBoundedContextInput {
  readonly stage: DeepCreationStageId;
  /** Verbatim original creator prompt (never replaced by bloated chat transcripts). */
  readonly originalPrompt: string;
  readonly hardConstraints?: readonly string[];
  readonly sealedArtifact?: SealedArtifactSummary;
  /** Candidate visual defects for targeted repair; ranked within the context budget. */
  readonly targetDefects?: readonly VisualCriticDefect[];
  /** Optional character budget cap; clamped to <= HARD_MAX_STAGE_CONTEXT_CHARS (32k). */
  readonly maxContextChars?: number;
}

export interface StageBoundedContext {
  readonly stage: DeepCreationStageId;
  readonly promptText: string;
  readonly charLength: number;
  readonly estimatedTokens: number;
  readonly originalPrompt: string;
  readonly hardConstraints: readonly string[];
  readonly sealedArtifactDigestHex?: string;
  readonly targetDefectIds: readonly string[];
  readonly droppedDefectCount: number;
  readonly truncatedSections: readonly string[];
}

export interface StageExecutionRequest {
  readonly stage: DeepCreationStageId;
  readonly providerId: string;
  readonly modelId: string;
  readonly isFallback: boolean;
  readonly isShadow: boolean;
  readonly boundedContext: StageBoundedContext;
  readonly budget: DeepCreationBudget;
  readonly signal?: AbortSignal;
}

export interface StageExecutionOutcome {
  readonly status: DeepCreationStageStatus;
  readonly actualProviderId?: string;
  readonly actualModelId?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly estimatedCostUsd?: number;
  readonly wallTimeMs?: number;
  readonly artifactDigestHex?: string;
  /**
   * Explicit attestation that a stage passed real verification/review checks when no new artifact
   * digest is produced (e.g. visual-critic or final-ship-gate). Bare text replies without
   * `artifactDigestHex` or `verifiedEvidence: true` are never marked `"completed"`.
   */
  readonly verifiedEvidence?: boolean;
  /** Optional quality score (0..100) used when computing shadow scoring deltas. */
  readonly qualityScore?: number;
  readonly unmetNote?: string;
  /** Optional updated sealed artifact summary produced by this stage for downstream stages. */
  readonly nextSealedArtifact?: SealedArtifactSummary;
  /** Optional defects surfaced by visual-critic for targeted-refinement. */
  readonly nextDefects?: readonly VisualCriticDefect[];
}

export type StageExecutorFn = (req: StageExecutionRequest) => Promise<StageExecutionOutcome>;

export interface StageModelRouterOptions {
  readonly depthMode: CreationDepthMode;
  readonly budget?: Partial<Omit<DeepCreationBudget, "mode">>;
  readonly assignments: readonly StageModelAssignment[];
  readonly nowMs?: () => number;
  readonly nowIso?: () => string;
}

export interface RunDeepCreationPlanInput {
  readonly originalPrompt: string;
  readonly hardConstraints?: readonly string[];
  readonly initialSealedArtifact?: SealedArtifactSummary;
  readonly initialDefects?: readonly VisualCriticDefect[];
  readonly stages?: readonly DeepCreationStageId[];
  readonly executeStage: StageExecutorFn;
  readonly executeShadowStage?: StageExecutorFn;
  readonly signal?: AbortSignal;
  readonly maxContextChars?: number;
  readonly onStageUpdated?: (receipt: StageExecutionReceipt) => void;
}

export type DeepCreationPlanStopReason =
  | "completed"
  | "fast_prototype_early_stop"
  | "paused"
  | "cancelled"
  | "wall_clock_budget_exceeded"
  | "cost_budget_exceeded"
  | "stage_failed"
  | "missing_stage_assignment";

export interface RunDeepCreationPlanResult {
  readonly depthMode: CreationDepthMode;
  readonly budget: DeepCreationBudget;
  readonly stopReason: DeepCreationPlanStopReason;
  readonly completedStages: readonly DeepCreationStageId[];
  readonly nextResumeStage?: DeepCreationStageId;
  readonly canContinueRefining: boolean;
  readonly stageReceipts: readonly StageExecutionReceipt[];
  readonly shadowScores: readonly StageShadowScoreRecord[];
  readonly elapsedMs: number;
  readonly totalEstimatedCostUsd: number;
  readonly paused: boolean;
  readonly unmetNotes: readonly string[];
}

function dedupeStrings(items: readonly (string | undefined | null)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Infers a sensible default `CreationDepthMode` from the user prompt when no explicit mode is forced.
 */
export function inferCreationDepthMode(
  originalPrompt: string,
  explicitMode?: CreationDepthMode,
): CreationDepthMode {
  if (explicitMode) {
    return CreationDepthModeSchema.parse(explicitMode);
  }
  const constraints = parseCreationConstraints(originalPrompt);
  if (DEEP_AAA_CUE_RE.test(originalPrompt) || constraints.blender.state === "required" ||
      constraints.webgpu.state === "required") {
    return "deep-aaa";
  }
  return "auto-refine";
}

/**
 * Returns the canonical stage sequence for a given `CreationDepthMode`.
 * - `fast-prototype` stops after `bootstrap-playable` so the user gets a fast playable draft
 *   while preserving a "Continue Refining" entry point into deeper stages.
 * - `auto-refine` and `deep-aaa` cover all 5 canonical stages.
 */
export function stagesForDepthMode(mode: CreationDepthMode): readonly DeepCreationStageId[] {
  if (mode === "fast-prototype") {
    return ["bootstrap-playable"];
  }
  return DEEP_CREATION_STAGE_ORDER;
}

/**
 * Validates that a `StageModelAssignment`'s probed provider capabilities satisfy the stage's needs.
 */
export function validateAssignmentCapabilitiesForStage(
  assignment: StageModelAssignment,
): { readonly ok: boolean; readonly reason?: string } {
  const parsed = StageModelAssignmentSchema.parse(assignment);
  const caps = parsed.capabilities;
  switch (parsed.stage) {
    case "bootstrap-playable":
    case "targeted-refinement":
      if (!caps.coding || !caps.toolCalling) {
        return {
          ok: false,
          reason: `Stage "${parsed.stage}" requires coding and toolCalling capabilities (provider "${parsed.providerId}")`,
        };
      }
      return { ok: true };
    case "asset-production":
      if (!caps.coding && !caps.blenderScripting) {
        return {
          ok: false,
          reason: `Stage "asset-production" requires coding or blenderScripting capability (provider "${parsed.providerId}")`,
        };
      }
      return { ok: true };
    case "visual-critic":
      if (!caps.multimodalVision) {
        return {
          ok: false,
          reason: `Stage "visual-critic" requires multimodalVision capability (provider "${parsed.providerId}")`,
        };
      }
      return { ok: true };
    case "final-ship-gate":
      if (!caps.coding && !caps.multimodalVision) {
        return {
          ok: false,
          reason: `Stage "final-ship-gate" requires coding or multimodalVision capability (provider "${parsed.providerId}")`,
        };
      }
      return { ok: true };
  }
}

/**
 * Strictly packs a lean, stage-bounded context handoff across stages/providers:
 * ONLY injects:
 * 1. Verbatim original user prompt
 * 2. Persistent hard constraints
 * 3. Current sealed artifact summary + SHA-256 digest
 * 4. Ranked visual defects to repair in this round
 *
 * Strictly forbids cross-stage/cross-model transfer of 500k redundant chat transcripts.
 */
export function buildStageBoundedContext(
  input: BuildStageBoundedContextInput,
): StageBoundedContext {
  const stage = DeepCreationStageIdSchema.parse(input.stage);
  const originalPrompt = input.originalPrompt;
  if (!originalPrompt.trim()) {
    throw new Error("buildStageBoundedContext requires a non-empty originalPrompt");
  }
  const hardConstraints = dedupeStrings(input.hardConstraints ?? []);
  const maxChars = Math.max(
    1_024,
    Math.min(
      HARD_MAX_STAGE_CONTEXT_CHARS,
      Math.floor(input.maxContextChars ?? DEFAULT_STAGE_CONTEXT_MAX_CHARS),
    ),
  );

  const rawDefects = input.targetDefects ?? [];
  const rankedDefects = [...rawDefects]
    .map((defect, index) => ({
      defect,
      index,
      rank: DEFECT_SEVERITY_ORDER[defect.severity] ?? 0,
    }))
    .sort((a, b) => (b.rank !== a.rank ? b.rank - a.rank : a.index - b.index));
  const selectedDefects = rankedDefects
    .slice(0, MAX_STAGE_TARGET_DEFECTS)
    .map((item) => item.defect);
  const droppedDefectCount = Math.max(0, rawDefects.length - selectedDefects.length);

  const truncatedSections: string[] = [];

  const renderSections = (opts: {
    summaryLimit: number;
    maxAssets: number;
    defectLimit: number;
    requiredOnly?: boolean;
  }): string => {
    const blocks: string[] = [];
    blocks.push(`## Stage: ${stage}`);
    blocks.push(`### Original Creator Prompt\n${originalPrompt}`);

    if (hardConstraints.length > 0) {
      blocks.push(
        `### Persistent Hard Constraints\n${hardConstraints.map((c) => `- ${c}`).join("\n")}`,
      );
    }

    if (opts.requiredOnly) return blocks.join("\n\n");
    if (input.sealedArtifact) {
      const artifactLines: string[] = [];
      if (input.sealedArtifact.revision !== undefined) {
        artifactLines.push(`Revision: v${input.sealedArtifact.revision}`);
      }
      if (input.sealedArtifact.artifactDigestHex) {
        artifactLines.push(`ArtifactDigest: ${input.sealedArtifact.artifactDigestHex}`);
      }
      const rawSummary = input.sealedArtifact.summary.trim();
      const boundedSummary =
        rawSummary.length > opts.summaryLimit
          ? `${rawSummary.slice(0, Math.max(64, opts.summaryLimit - 1))}…`
          : rawSummary;
      artifactLines.push(`Summary: ${boundedSummary}`);
      const assets = dedupeStrings(input.sealedArtifact.keyAssets ?? []).slice(0, opts.maxAssets);
      if (assets.length > 0) {
        artifactLines.push(`KeyAssets: ${assets.join(", ")}`);
      }
      blocks.push(`### Sealed Artifact Summary\n${artifactLines.join("\n")}`);
    }

    if (selectedDefects.length > 0) {
      const defectLines = selectedDefects.map((defect) => {
        const budgetHint = defect.fixBudgetHint ? ` | budget=${defect.fixBudgetHint}` : "";
        const rawLine =
          `- [${defect.severity.toUpperCase()}/${defect.dimension}] ${defect.defectId} @ ${defect.targetSlotOrModule} (${defect.regionHint}): ` +
          `${defect.observedProblem} | check: ${defect.reproducibleCheck}${budgetHint}`;
        return rawLine.length > opts.defectLimit
          ? `${rawLine.slice(0, Math.max(80, opts.defectLimit - 1))}…`
          : rawLine;
      });
      blocks.push(`### Target Defects (${selectedDefects.length})\n${defectLines.join("\n")}`);
    }

    return blocks.join("\n\n");
  };

  let promptText = renderSections({
    summaryLimit: 2_400,
    maxAssets: 16,
    defectLimit: 600,
  });

  if (promptText.length > maxChars) {
    truncatedSections.push("sealedArtifact");
    promptText = renderSections({
      summaryLimit: 800,
      maxAssets: 6,
      defectLimit: 360,
    });
  }
  if (promptText.length > maxChars) {
    // Budgets apply to optional context only, never to the brief or explicit constraints.
    const required = renderSections({ summaryLimit: 0, maxAssets: 0, defectLimit: 0, requiredOnly: true });
    truncatedSections.push("boundedCap");
    promptText = required.length >= maxChars ? required : `${promptText.slice(0, maxChars - 1)}…`;
  }

  return {
    stage,
    promptText,
    charLength: promptText.length,
    estimatedTokens: Math.ceil(promptText.length / 4),
    originalPrompt,
    hardConstraints,
    ...(input.sealedArtifact?.artifactDigestHex
      ? { sealedArtifactDigestHex: input.sealedArtifact.artifactDigestHex }
      : {}),
    targetDefectIds: selectedDefects.map((d) => d.defectId),
    droppedDefectCount,
    truncatedSections,
  };
}

/**
 * Multi-stage creation router for Wave 3D (`fast-prototype`, `auto-refine`, `deep-aaa`):
 * - Assigns probed provider/model pairs per stage with optional shadow scoring
 * - Enforces lean stage-bounded context handoffs (preventing 500k transcript bloat)
 * - Supervises wall-clock budget, cost budget, AbortSignal, pause/resume, and provider fallback
 * - Enforces `@pressmake/protocol`'s `assertHonestStageReceipts` on every receipt update
 */
export class StageModelRouter {
  readonly depthMode: CreationDepthMode;
  readonly budget: DeepCreationBudget;
  private readonly primaryByStage = new Map<DeepCreationStageId, StageModelAssignment>();
  private readonly shadowByStage = new Map<DeepCreationStageId, StageModelAssignment>();
  private readonly receiptsByStage = new Map<DeepCreationStageId, StageExecutionReceipt>();
  private readonly shadowScores: StageShadowScoreRecord[] = [];
  private readonly nowMs: () => number;
  private readonly nowIso: () => string;

  private startedAtMs: number | null = null;
  private accumulatedElapsedMs = 0;
  private totalEstimatedCostUsd = 0;
  private paused = false;
  private pauseReason: string | undefined;

  constructor(options: StageModelRouterOptions) {
    this.depthMode = CreationDepthModeSchema.parse(options.depthMode);
    const defaults = defaultDeepCreationBudget(this.depthMode);
    this.budget = DeepCreationBudgetSchema.parse({
      ...defaults,
      ...options.budget,
      mode: this.depthMode,
    });
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.nowIso = options.nowIso ?? (() => new Date(this.nowMs()).toISOString());

    for (const rawAssignment of options.assignments) {
      const assignment = StageModelAssignmentSchema.parse(rawAssignment);
      if (assignment.shadowOnly) {
        this.shadowByStage.set(assignment.stage, assignment);
      } else {
        this.primaryByStage.set(assignment.stage, assignment);
      }
    }
  }

  remainingBudgetMs(elapsedMs: number, spentUsd: number): number {
    if (this.budget.maxCostUsd !== undefined && spentUsd >= this.budget.maxCostUsd) return 0;
    if (this.budget.maxWallClockMinutes === undefined) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.budget.maxWallClockMinutes * 60_000 - elapsedMs);
  }

  /**
   * Returns a finite wall-clock turn deadline only when an explicit budget or override bounds the turn.
   * Default creation flows are unbounded (`null`) so active AI creation finishes naturally unless cancelled by the user.
   */
  turnDeadlineMs(
    _stage: DeepCreationStageId,
    remaining: number,
    _resumeFromCandidateSourceRev?: string,
    explicitLimitMs?: number,
  ): number | null {
    const candidates: number[] = [];
    if (Number.isFinite(remaining)) {
      candidates.push(Math.max(0, remaining));
    }
    if (typeof explicitLimitMs === "number" && Number.isFinite(explicitLimitMs)) {
      candidates.push(Math.max(0, explicitLimitMs));
    }
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  getPrimaryAssignment(stage: DeepCreationStageId): StageModelAssignment | undefined {
    return this.primaryByStage.get(stage);
  }

  getShadowAssignment(stage: DeepCreationStageId): StageModelAssignment | undefined {
    return this.shadowByStage.get(stage);
  }

  isPaused(): boolean {
    return this.paused;
  }

  getPauseReason(): string | undefined {
    return this.pauseReason;
  }

  pause(reason = "Paused by user at stage boundary"): void {
    this.paused = true;
    this.pauseReason = reason;
  }

  resume(): void {
    this.paused = false;
    this.pauseReason = undefined;
  }

  getElapsedMs(): number {
    if (this.startedAtMs === null) {
      return this.accumulatedElapsedMs;
    }
    return this.accumulatedElapsedMs + Math.max(0, Math.round(this.nowMs() - this.startedAtMs));
  }

  getTotalEstimatedCostUsd(): number {
    return Number(this.totalEstimatedCostUsd.toFixed(6));
  }

  getStageReceipts(): StageExecutionReceipt[] {
    const ordered: StageExecutionReceipt[] = [];
    for (const stage of DEEP_CREATION_STAGE_ORDER) {
      const receipt = this.receiptsByStage.get(stage);
      if (receipt) ordered.push({ ...receipt });
    }
    assertHonestStageReceipts(ordered);
    return ordered;
  }

  getShadowScores(): StageShadowScoreRecord[] {
    return this.shadowScores.map((entry) => ({ ...entry }));
  }

  /**
   * Restores completed stage receipts from a persisted `CreationJobReceipt` (or receipt array)
   * so execution resumes cleanly from the first non-completed stage without rebuilding prior stages.
   */
  resumeFromReceipt(
    source:
      | Pick<
          CreationJobReceipt,
          "stageReceipts" | "shadowScores" | "totalEstimatedCostUsd" | "paused"
        >
      | readonly StageExecutionReceipt[],
  ): {
    readonly completedStages: readonly DeepCreationStageId[];
    readonly nextResumeStage?: DeepCreationStageId;
    readonly stageReceipts: readonly StageExecutionReceipt[];
  } {
    const isReceiptArray = (
      value: typeof source,
    ): value is readonly StageExecutionReceipt[] => Array.isArray(value);
    const incomingReceipts: readonly StageExecutionReceipt[] = isReceiptArray(source)
      ? source
      : (source.stageReceipts ?? []);
    const validated = incomingReceipts.map((item) => StageExecutionReceiptSchema.parse(item));
    // Honest receipt law: never accept a dishonestly checked-off receipt!
    assertHonestStageReceipts(validated);

    this.receiptsByStage.clear();
    let restoredWallMs = 0;
    let summedCost = 0;

    for (const receipt of validated) {
      this.receiptsByStage.set(receipt.stage, receipt);
      restoredWallMs += receipt.wallTimeMs;
      if (receipt.estimatedCostUsd !== undefined) {
        summedCost += receipt.estimatedCostUsd;
      }
    }

    this.accumulatedElapsedMs = restoredWallMs;
    this.startedAtMs = null;

    if (!isReceiptArray(source)) {
      if (source.shadowScores?.length) {
        this.shadowScores.length = 0;
        for (const record of source.shadowScores) {
          this.shadowScores.push(StageShadowScoreRecordSchema.parse(record));
        }
      }
      this.totalEstimatedCostUsd =
        source.totalEstimatedCostUsd !== undefined
          ? Math.max(source.totalEstimatedCostUsd, summedCost)
          : summedCost;
    } else {
      this.totalEstimatedCostUsd = summedCost;
    }

    this.paused = false;
    this.pauseReason = undefined;

    const planned = stagesForDepthMode(this.depthMode);
    const completedStages = planned.filter(
      (stage) => this.receiptsByStage.get(stage)?.status === "completed",
    );
    const nextResumeStage = planned.find(
      (stage) => this.receiptsByStage.get(stage)?.status !== "completed",
    );

    return {
      completedStages,
      ...(nextResumeStage ? { nextResumeStage } : {}),
      stageReceipts: this.getStageReceipts(),
    };
  }

  /**
   * Executes the stage plan according to `depthMode`, `budget`, `assignments`, pause/cancel state,
   * and automatic provider fallback, enforcing honest stage receipts at every boundary.
   */
  async runPlan(input: RunDeepCreationPlanInput): Promise<RunDeepCreationPlanResult> {
    const stages = input.stages?.length
      ? input.stages.map((s) => DeepCreationStageIdSchema.parse(s))
      : stagesForDepthMode(this.depthMode);

    const wallClockLimitMs =
      this.budget.maxWallClockMinutes !== undefined
        ? this.budget.maxWallClockMinutes * 60_000
        : Number.POSITIVE_INFINITY;
    const hardConstraints = dedupeStrings(input.hardConstraints ?? []);
    let currentSealedArtifact = input.initialSealedArtifact;
    let currentDefects = input.initialDefects ? [...input.initialDefects] : [];
    const unmetNotes: string[] = [];

    this.startedAtMs = this.nowMs();
    let stopReason: DeepCreationPlanStopReason =
      this.depthMode === "fast-prototype" ? "fast_prototype_early_stop" : "completed";

    try {
      for (const stage of stages) {
        const existing = this.receiptsByStage.get(stage);
        if (existing?.status === "completed") {
          continue;
        }

        // 1. Check cancellation before launching stage
        if (input.signal?.aborted) {
          this.upsertReceipt(
            this.buildTerminalNonExecutedReceipt(
              stage,
              "cancelled",
              "Cancelled before stage execution",
            ),
            input.onStageUpdated,
          );
          stopReason = "cancelled";
          break;
        }

        // 2. Check pause before launching stage
        if (this.paused) {
          const note = this.pauseReason ?? "Paused at stage boundary";
          this.upsertReceipt(
            this.buildTerminalNonExecutedReceipt(stage, "paused", note),
            input.onStageUpdated,
          );
          stopReason = "paused";
          break;
        }

        // 3. Check wall-clock budget (only when an explicit wall-clock limit is configured)
        if (Number.isFinite(wallClockLimitMs) && this.getElapsedMs() >= wallClockLimitMs) {
          const note = `Wall-clock budget (${this.budget.maxWallClockMinutes}m) exhausted before stage "${stage}"`;
          unmetNotes.push(note);
          this.upsertReceipt(
            this.buildTerminalNonExecutedReceipt(stage, "skipped_unmet", note),
            input.onStageUpdated,
          );
          stopReason = "wall_clock_budget_exceeded";
          break;
        }

        // 4. Check cost budget
        if (
          this.budget.maxCostUsd !== undefined &&
          this.totalEstimatedCostUsd >= this.budget.maxCostUsd
        ) {
          const note = `Cost budget ($${this.budget.maxCostUsd.toFixed(2)}) exhausted before stage "${stage}"`;
          unmetNotes.push(note);
          this.upsertReceipt(
            this.buildTerminalNonExecutedReceipt(stage, "skipped_unmet", note),
            input.onStageUpdated,
          );
          stopReason = "cost_budget_exceeded";
          break;
        }

        // 5. Resolve and validate stage model assignment
        const assignment = this.primaryByStage.get(stage);
        if (!assignment) {
          const note = `No probed provider assignment configured for stage "${stage}"`;
          unmetNotes.push(note);
          this.upsertReceipt(
            StageExecutionReceiptSchema.parse({
              stage,
              status: "skipped_unmet",
              assignedProviderId: "unassigned",
              assignedModelId: "unassigned",
              wallTimeMs: 0,
              unmetNote: truncateCreationDiagnostic(note),
              updatedAtIso: this.nowIso(),
            }),
            input.onStageUpdated,
          );
          stopReason = "missing_stage_assignment";
          break;
        }

        const capCheck = validateAssignmentCapabilitiesForStage(assignment);
        if (!capCheck.ok) {
          const note = capCheck.reason ?? `Provider capability mismatch for stage "${stage}"`;
          unmetNotes.push(note);
          this.upsertReceipt(
            StageExecutionReceiptSchema.parse({
              stage,
              status: "skipped_unmet",
              assignedProviderId: assignment.providerId,
              assignedModelId: assignment.modelId,
              wallTimeMs: 0,
              unmetNote: truncateCreationDiagnostic(note),
              updatedAtIso: this.nowIso(),
            }),
            input.onStageUpdated,
          );
          stopReason = "missing_stage_assignment";
          break;
        }

        // 6. Pack lean bounded context (strictly no 500k transcript dump)
        const boundedContext = buildStageBoundedContext({
          stage,
          originalPrompt: input.originalPrompt,
          hardConstraints,
          ...(currentSealedArtifact ? { sealedArtifact: currentSealedArtifact } : {}),
          ...(currentDefects.length > 0 ? { targetDefects: currentDefects } : {}),
          ...(input.maxContextChars !== undefined ? { maxContextChars: input.maxContextChars } : {}),
        });

        this.upsertReceipt(
          StageExecutionReceiptSchema.parse({
            stage,
            status: "running",
            assignedProviderId: assignment.providerId,
            assignedModelId: assignment.modelId,
            wallTimeMs: 0,
            updatedAtIso: this.nowIso(),
          }),
          input.onStageUpdated,
        );

        const stageResult = await this.executeStageWithFallback({
          stage,
          assignment,
          boundedContext,
          executeStage: input.executeStage,
          ...(input.signal ? { signal: input.signal } : {}),
        });

        const finalReceipt = stageResult.receipt;
        this.upsertReceipt(finalReceipt, input.onStageUpdated);
        if (finalReceipt.estimatedCostUsd !== undefined) {
          this.totalEstimatedCostUsd = Number(
            (this.totalEstimatedCostUsd + finalReceipt.estimatedCostUsd).toFixed(6),
          );
        }

        if (stageResult.outcome?.nextSealedArtifact) {
          currentSealedArtifact = stageResult.outcome.nextSealedArtifact;
        }
        if (stageResult.outcome?.nextDefects) {
          currentDefects = [...stageResult.outcome.nextDefects];
        }

        // 7. Optional shadow scoring (never blocks or alters primary outcome)
        const shadowAssignment = this.shadowByStage.get(stage);
        if (
          finalReceipt.status === "completed" &&
          shadowAssignment &&
          (input.executeShadowStage || assignment.capabilities.supportsShadowScoring)
        ) {
          const shadowRunner = input.executeShadowStage ?? input.executeStage;
          await this.runShadowComparison({
            stage,
            primaryReceipt: finalReceipt,
            primaryQualityScore: stageResult.outcome?.qualityScore ?? 0,
            shadowAssignment,
            boundedContext,
            executeShadowStage: shadowRunner,
            ...(input.signal ? { signal: input.signal } : {}),
          });
        }

        if (finalReceipt.status !== "completed") {
          if (finalReceipt.unmetNote) unmetNotes.push(finalReceipt.unmetNote);
          if (finalReceipt.status === "cancelled" || input.signal?.aborted) {
            stopReason = "cancelled";
          } else if (finalReceipt.status === "paused" || this.paused) {
            stopReason = "paused";
          } else {
            stopReason = "stage_failed";
          }
          break;
        }

        // If user requested pause while this stage was finishing, stop cleanly at boundary!
        if (this.paused) {
          stopReason = "paused";
          break;
        }
      }
    } finally {
      if (this.startedAtMs !== null) {
        this.accumulatedElapsedMs += Math.max(0, Math.round(this.nowMs() - this.startedAtMs));
        this.startedAtMs = null;
      }
    }

    const receipts = this.getStageReceipts();
    assertHonestStageReceipts(receipts);

    const completedStages = DEEP_CREATION_STAGE_ORDER.filter(
      (stage) => this.receiptsByStage.get(stage)?.status === "completed",
    );
    const nextResumeStage = DEEP_CREATION_STAGE_ORDER.find(
      (stage) => this.receiptsByStage.get(stage)?.status !== "completed",
    );

    const canContinueRefining =
      this.depthMode === "fast-prototype"
        ? completedStages.includes("bootstrap-playable")
        : nextResumeStage !== undefined;

    return {
      depthMode: this.depthMode,
      budget: this.budget,
      stopReason,
      completedStages,
      ...(nextResumeStage ? { nextResumeStage } : {}),
      canContinueRefining,
      stageReceipts: receipts,
      shadowScores: this.getShadowScores(),
      elapsedMs: this.getElapsedMs(),
      totalEstimatedCostUsd: this.getTotalEstimatedCostUsd(),
      paused: this.paused,
      unmetNotes: dedupeStrings(unmetNotes),
    };
  }

  private async executeStageWithFallback(params: {
    readonly stage: DeepCreationStageId;
    readonly assignment: StageModelAssignment;
    readonly boundedContext: StageBoundedContext;
    readonly executeStage: StageExecutorFn;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly receipt: StageExecutionReceipt;
    readonly outcome?: StageExecutionOutcome;
  }> {
    const attempt = async (
      providerId: string,
      modelId: string,
      isFallback: boolean,
    ): Promise<{ ok: true; outcome: StageExecutionOutcome; wallTimeMs: number } | { ok: false; error: string; wallTimeMs: number }> => {
      const start = this.nowMs();
      try {
        const outcome = await params.executeStage({
          stage: params.stage,
          providerId,
          modelId,
          isFallback,
          isShadow: false,
          boundedContext: params.boundedContext,
          budget: this.budget,
          ...(params.signal ? { signal: params.signal } : {}),
        });
        const measuredWall = Math.max(0, Math.round(this.nowMs() - start));
        const wallTimeMs =
          outcome.wallTimeMs !== undefined ? Math.max(0, Math.round(outcome.wallTimeMs)) : measuredWall;
        return { ok: true, outcome, wallTimeMs };
      } catch (err) {
        const measuredWall = Math.max(0, Math.round(this.nowMs() - start));
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message, wallTimeMs: measuredWall };
      }
    };

    const buildValidatedReceipt = (
      out: StageExecutionOutcome,
      totalWallTimeMs: number,
    ): StageExecutionReceipt => {
      const telemetryProvider = out.actualProviderId?.trim() || undefined;
      const telemetryModel = out.actualModelId?.trim() || undefined;

      // An executor can return provisional provider telemetry together with
      // the host's newly sealed output. A critic needs an actual review verdict.
      const author = params.stage === "bootstrap-playable" || params.stage === "targeted-refinement";
      const digest = out.artifactDigestHex ?? (author ? out.nextSealedArtifact?.artifactDigestHex : undefined);
      const freshOutput = author && digest && digest !== params.boundedContext.sealedArtifactDigestHex &&
        (!out.nextSealedArtifact?.artifactDigestHex || out.nextSealedArtifact.artifactDigestHex === digest);
      const verifiedPending = out.status === "pending" && !params.signal?.aborted &&
        (out.verifiedEvidence === true || freshOutput);
      const status = verifiedPending ? "completed" : out.status;
      if (status === "completed") {
        const hasRealTelemetry = Boolean(telemetryModel);
        const hasExecutionProof = Boolean(digest) || out.verifiedEvidence === true;
        if (!hasRealTelemetry || !hasExecutionProof) {
          const reasons: string[] = [];
          if (!hasRealTelemetry) {
            reasons.push("missing runtime actualModelId telemetry");
          }
          if (!hasExecutionProof) {
            reasons.push("missing artifactDigestHex or verifiedEvidence proof");
          }
          const reasonText = `Refusing dishonest completion for stage "${params.stage}": ${reasons.join("; ")}`;
          const downgraded = StageExecutionReceiptSchema.parse({
            stage: params.stage,
            status: "failed",
            assignedProviderId: params.assignment.providerId,
            assignedModelId: params.assignment.modelId,
            ...(telemetryProvider ? { actualProviderId: telemetryProvider } : {}),
            ...(telemetryModel ? { actualModelId: telemetryModel } : {}),
            ...(out.inputTokens !== undefined ? { inputTokens: out.inputTokens } : {}),
            ...(out.outputTokens !== undefined ? { outputTokens: out.outputTokens } : {}),
            ...(out.estimatedCostUsd !== undefined ? { estimatedCostUsd: out.estimatedCostUsd } : {}),
            wallTimeMs: totalWallTimeMs,
            ...(out.artifactDigestHex ? { artifactDigestHex: out.artifactDigestHex } : {}),
            unmetNote: truncateCreationDiagnostic(reasonText),
            updatedAtIso: this.nowIso(),
          });
          assertHonestStageReceipts([downgraded]);
          return downgraded;
        }
      }

      const effectiveStatus =
        params.signal?.aborted && status !== "completed" ? "cancelled" : status;
      const receipt = StageExecutionReceiptSchema.parse({
        stage: params.stage,
        status: effectiveStatus,
        assignedProviderId: params.assignment.providerId,
        assignedModelId: params.assignment.modelId,
        ...(telemetryProvider ? { actualProviderId: telemetryProvider } : {}),
        ...(telemetryModel ? { actualModelId: telemetryModel } : {}),
        ...(out.inputTokens !== undefined ? { inputTokens: out.inputTokens } : {}),
        ...(out.outputTokens !== undefined ? { outputTokens: out.outputTokens } : {}),
        ...(out.estimatedCostUsd !== undefined ? { estimatedCostUsd: out.estimatedCostUsd } : {}),
        wallTimeMs: totalWallTimeMs,
        ...(digest ? { artifactDigestHex: digest } : {}),
        ...(out.unmetNote && !verifiedPending ? { unmetNote: truncateCreationDiagnostic(out.unmetNote) } : {}),
        updatedAtIso: this.nowIso(),
      });
      assertHonestStageReceipts([receipt]);
      return receipt;
    };

    const primaryAttempt = await attempt(
      params.assignment.providerId,
      params.assignment.modelId,
      false,
    );

    if (primaryAttempt.ok && primaryAttempt.outcome.status !== "failed") {
      const receipt = buildValidatedReceipt(primaryAttempt.outcome, primaryAttempt.wallTimeMs);
      return { receipt, outcome: primaryAttempt.outcome };
    }

    const primaryError = primaryAttempt.ok
      ? primaryAttempt.outcome.unmetNote ?? `Primary provider "${params.assignment.providerId}" failed`
      : primaryAttempt.error;

    // Automatic fallback when configured and not cancelled/paused
    if (
      !params.signal?.aborted &&
      !this.paused &&
      params.assignment.fallbackProviderId &&
      params.assignment.fallbackModelId
    ) {
      const fallbackAttempt = await attempt(
        params.assignment.fallbackProviderId,
        params.assignment.fallbackModelId,
        true,
      );
      if (fallbackAttempt.ok && fallbackAttempt.outcome.status !== "failed") {
        const receipt = buildValidatedReceipt(
          fallbackAttempt.outcome,
          primaryAttempt.wallTimeMs + fallbackAttempt.wallTimeMs,
        );
        return { receipt, outcome: fallbackAttempt.outcome };
      }

      const fallbackError = fallbackAttempt.ok
        ? fallbackAttempt.outcome.unmetNote ?? "Fallback provider failed"
        : fallbackAttempt.error;
      const fallbackTelemetryProvider = fallbackAttempt.ok
        ? fallbackAttempt.outcome.actualProviderId?.trim() || undefined
        : undefined;
      const fallbackTelemetryModel = fallbackAttempt.ok
        ? fallbackAttempt.outcome.actualModelId?.trim() || undefined
        : undefined;
      const receipt = StageExecutionReceiptSchema.parse({
        stage: params.stage,
        status: params.signal?.aborted ? "cancelled" : "failed",
        assignedProviderId: params.assignment.providerId,
        assignedModelId: params.assignment.modelId,
        ...(fallbackTelemetryProvider ? { actualProviderId: fallbackTelemetryProvider } : {}),
        ...(fallbackTelemetryModel ? { actualModelId: fallbackTelemetryModel } : {}),
        wallTimeMs: primaryAttempt.wallTimeMs + fallbackAttempt.wallTimeMs,
        unmetNote: truncateCreationDiagnostic(
          `Primary (${params.assignment.providerId}) failed: ${primaryError}; fallback (${params.assignment.fallbackProviderId}) failed: ${fallbackError}`,
        ),
        updatedAtIso: this.nowIso(),
      });
      return { receipt };
    }

    const primaryTelemetryProvider = primaryAttempt.ok
      ? primaryAttempt.outcome.actualProviderId?.trim() || undefined
      : undefined;
    const primaryTelemetryModel = primaryAttempt.ok
      ? primaryAttempt.outcome.actualModelId?.trim() || undefined
      : undefined;
    const receipt = StageExecutionReceiptSchema.parse({
      stage: params.stage,
      status: params.signal?.aborted ? "cancelled" : "failed",
      assignedProviderId: params.assignment.providerId,
      assignedModelId: params.assignment.modelId,
      ...(primaryTelemetryProvider ? { actualProviderId: primaryTelemetryProvider } : {}),
      ...(primaryTelemetryModel ? { actualModelId: primaryTelemetryModel } : {}),
      wallTimeMs: primaryAttempt.wallTimeMs,
      unmetNote: truncateCreationDiagnostic(
        `Provider "${params.assignment.providerId}" failed at stage "${params.stage}": ${primaryError}`,
      ),
      updatedAtIso: this.nowIso(),
    });
    return { receipt };
  }

  private async runShadowComparison(params: {
    readonly stage: DeepCreationStageId;
    readonly primaryReceipt: StageExecutionReceipt;
    readonly primaryQualityScore: number;
    readonly shadowAssignment: StageModelAssignment;
    readonly boundedContext: StageBoundedContext;
    readonly executeShadowStage: StageExecutorFn;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    if (params.signal?.aborted) return;
    const start = this.nowMs();
    try {
      const shadowOut = await params.executeShadowStage({
        stage: params.stage,
        providerId: params.shadowAssignment.providerId,
        modelId: params.shadowAssignment.modelId,
        isFallback: false,
        isShadow: true,
        boundedContext: params.boundedContext,
        budget: this.budget,
        ...(params.signal ? { signal: params.signal } : {}),
      });
      const shadowActualModel = shadowOut.actualModelId?.trim();
      if (shadowOut.status !== "completed" || !shadowActualModel) {
        return;
      }
      const shadowWallMs =
        shadowOut.wallTimeMs !== undefined
          ? Math.max(0, Math.round(shadowOut.wallTimeMs))
          : Math.max(0, Math.round(this.nowMs() - start));
      const shadowScore = shadowOut.qualityScore ?? 0;
      const primaryCost = params.primaryReceipt.estimatedCostUsd ?? 0;
      const shadowCost = shadowOut.estimatedCostUsd;
      const record = StageShadowScoreRecordSchema.parse({
        stage: params.stage,
        primaryProviderId:
          params.primaryReceipt.actualProviderId ?? params.primaryReceipt.assignedProviderId,
        primaryModelId:
          params.primaryReceipt.actualModelId ?? params.primaryReceipt.assignedModelId,
        shadowProviderId: shadowOut.actualProviderId?.trim() || params.shadowAssignment.providerId,
        shadowModelId: shadowActualModel,
        scoreDelta: Number((shadowScore - params.primaryQualityScore).toFixed(2)),
        wallTimeDeltaMs: Math.round(shadowWallMs - params.primaryReceipt.wallTimeMs),
        ...(shadowCost !== undefined
          ? { costDeltaUsd: Number((shadowCost - primaryCost).toFixed(6)) }
          : {}),
        recordedAtIso: this.nowIso(),
      });
      this.shadowScores.push(record);
    } catch {
      // Shadow scoring is strictly non-blocking and must never fail primary stage delivery.
    }
  }

  private buildTerminalNonExecutedReceipt(
    stage: DeepCreationStageId,
    status: "paused" | "cancelled" | "skipped_unmet",
    note: string,
  ): StageExecutionReceipt {
    const assignment = this.primaryByStage.get(stage);
    return StageExecutionReceiptSchema.parse({
      stage,
      status,
      assignedProviderId: assignment?.providerId ?? "unassigned",
      assignedModelId: assignment?.modelId ?? "unassigned",
      wallTimeMs: 0,
      unmetNote: truncateCreationDiagnostic(note),
      updatedAtIso: this.nowIso(),
    });
  }

  private upsertReceipt(
    receipt: StageExecutionReceipt,
    onStageUpdated?: (receipt: StageExecutionReceipt) => void,
  ): void {
    const validated = StageExecutionReceiptSchema.parse(receipt);
    assertHonestStageReceipts([validated]);
    this.receiptsByStage.set(validated.stage, validated);
    onStageUpdated?.(validated);
  }
}
