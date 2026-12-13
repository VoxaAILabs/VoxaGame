import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  CreationJobReceiptSchema,
  deriveVisualDeliveryState,
  isCreationJobDeliverable,
  type CreationJobReceipt,
  type CreationStageId,
  type VisualDeliveryState,
  type VisualReviewBackend,
  type VisualReviewDefect,
  type VisualReviewStatus,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";

export const CREATION_JOB_RECEIPT_REL_PATH = ".pressmake/creation-job.json";
export const DEFAULT_MAX_REFINEMENT_ROUNDS = 3;

const WEBGPU_REQUIREMENT_RE = /\bwebgpu\b|\btsl\b/i;
const BLENDER_REQUIREMENT_RE = /\bblender\b/i;

export interface HostCapabilitySnapshot {
  /** Active rendering backend actually observed/available (e.g. "webgl2" vs "webgpu"). */
  readonly activeBackend?: VisualReviewBackend;
  /** Whether an isolated Blender asset-generation runner is available for this job. */
  readonly blenderAvailable?: boolean;
  /** Additional known host gaps to record verbatim. */
  readonly extraGaps?: readonly string[];
}

export interface CreateCreationJobParams {
  readonly projectId: string;
  /** Verbatim original creator prompt (never truncated). */
  readonly originalPrompt: string;
  readonly jobId?: string;
  readonly hardConstraints?: readonly string[];
  readonly unmetRequirements?: readonly string[];
  readonly maxRefinementRounds?: number;
  readonly now?: string;
}

export interface MarkPlayableDraftParams {
  readonly activeDraftRevision?: number;
  readonly unmetRequirements?: readonly string[];
  readonly now?: string;
}

export interface EnterVisualReviewParams {
  readonly activeDraftRevision?: number;
  readonly unmetRequirements?: readonly string[];
  readonly now?: string;
}

export interface RecordVisualReviewOutcomeParams {
  readonly passed: boolean;
  readonly defects?: readonly VisualReviewDefect[];
  readonly unmetRequirements?: readonly string[];
  readonly deliverableRevision?: number;
  readonly now?: string;
}

export interface AdvanceRefinementRoundParams {
  readonly activeDraftRevision?: number;
  readonly openDefects?: readonly VisualReviewDefect[];
  readonly unmetRequirements?: readonly string[];
  readonly now?: string;
}

export interface StopWithGapsParams {
  readonly unmetRequirements?: readonly string[];
  readonly openDefects?: readonly VisualReviewDefect[];
  readonly reason?: string;
  readonly now?: string;
}

export interface CreationJobStatusSummary {
  readonly stage: CreationStageId;
  readonly deliveryState: VisualDeliveryState;
  readonly deliverable: boolean;
  readonly playabilityVerified: boolean;
  readonly visualReviewStatus: VisualReviewStatus;
  readonly refinementRound: number;
  readonly maxRefinementRounds: number;
  readonly unmetRequirements: readonly string[];
  readonly openDefects: readonly VisualReviewDefect[];
  readonly summaryZh: string;
  readonly summaryEn: string;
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

function timestamp(now?: string): string {
  return now ?? new Date().toISOString();
}

/**
 * Extracts explicit hard technical/pipeline requirements from a verbatim creator prompt
 * and compares them against observed host/runtime capabilities so unmet requirements
 * (such as WebGPU or Blender) are explicitly tracked and never silently dropped or falsely
 * marked as delivered.
 */
export function detectHardRequirementGaps(
  originalPrompt: string,
  capabilities: HostCapabilitySnapshot = {},
): {
  readonly hardConstraints: string[];
  readonly unmetRequirements: string[];
} {
  const hardConstraints: string[] = [];
  const unmetRequirements: string[] = [];

  if (WEBGPU_REQUIREMENT_RE.test(originalPrompt)) {
    hardConstraints.push("WebGPU rendering backend requested in creator prompt");
    if (capabilities.activeBackend && capabilities.activeBackend !== "webgpu") {
      unmetRequirements.push(
        `WebGPU backend gap: requested WebGPU, active runtime backend is "${capabilities.activeBackend}"`,
      );
    }
  }

  if (BLENDER_REQUIREMENT_RE.test(originalPrompt)) {
    hardConstraints.push("Blender asset pipeline requested in creator prompt");
    if (capabilities.blenderAvailable === false) {
      unmetRequirements.push(
        "Blender pipeline gap: requested Blender asset workflow is unavailable in the current host environment",
      );
    }
  }

  if (capabilities.extraGaps?.length) {
    for (const gap of capabilities.extraGaps) {
      const trimmed = gap.trim();
      if (trimmed) unmetRequirements.push(trimmed);
    }
  }

  return {
    hardConstraints: dedupeStrings(hardConstraints),
    unmetRequirements: dedupeStrings(unmetRequirements),
  };
}

/**
 * Initializes a new CreationJobReceipt at `workspace_ready` with verbatim prompt custody.
 */
export function createCreationJobReceipt(params: CreateCreationJobParams): CreationJobReceipt {
  if (!params.originalPrompt || params.originalPrompt.length === 0) {
    throw new Error("CreationJob requires a non-empty verbatim originalPrompt");
  }
  return CreationJobReceiptSchema.parse({
    schemaVersion: 1,
    jobId: params.jobId?.trim() || `job-${randomUUID().slice(0, 12)}`,
    projectId: params.projectId,
    promptSha256: sha256Hex(params.originalPrompt),
    originalPrompt: params.originalPrompt,
    hardConstraints: dedupeStrings(params.hardConstraints ?? []),
    stage: "workspace_ready",
    playabilityVerified: false,
    visualReviewStatus: "not_captured",
    refinementRound: 0,
    maxRefinementRounds: params.maxRefinementRounds ?? DEFAULT_MAX_REFINEMENT_ROUNDS,
    unmetRequirements: dedupeStrings(params.unmetRequirements ?? []),
    openDefects: [],
    updatedAt: timestamp(params.now),
  });
}

/**
 * Advances a job to `playable_draft` once technical playability is verified (preserving the <=60s
 * first-playable SLO clock) without conflating playable preview with formal visual delivery.
 */
export function markCreationJobPlayableDraft(
  receipt: CreationJobReceipt,
  params: MarkPlayableDraftParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDraftRevision = params.activeDraftRevision ?? parsed.activeDraftRevision;
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "playable_draft",
    playabilityVerified: true,
    visualReviewStatus:
      parsed.visualReviewStatus === "visual_passed"
        ? "pending_visual_review"
        : parsed.visualReviewStatus,
    ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Advances a verified playable draft into `visual_review` (`visual_review_pending`), waiting
 * for multimodal visual critique / human blind review or targeted refinement.
 */
export function enterCreationJobVisualReview(
  receipt: CreationJobReceipt,
  params: EnterVisualReviewParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  if (!parsed.playabilityVerified) {
    throw new Error(
      `Cannot enter visual_review before playability is verified (current stage: ${parsed.stage})`,
    );
  }
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDraftRevision = params.activeDraftRevision ?? parsed.activeDraftRevision;
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "visual_review",
    playabilityVerified: true,
    visualReviewStatus: "pending_visual_review",
    ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Records a formal visual review outcome.
 * - Transitions to `deliverable` ONLY when playability is verified, formal visual review passed,
 *   `unmetRequirements` is empty, AND there are zero critical open defects.
 * - When visual review passes but hard `unmetRequirements` (e.g. WebGPU/Blender) or critical
 *   defects remain, transitions honestly to `stopped_with_gaps` (NEVER falsely claiming deliverable).
 * - When visual review fails, transitions to `refining` (if rounds remain) or `stopped_with_gaps`.
 */
export function recordCreationJobVisualReviewOutcome(
  receipt: CreationJobReceipt,
  params: RecordVisualReviewOutcomeParams,
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  if (!parsed.playabilityVerified) {
    throw new Error(
      `Cannot record visual review outcome before playability is verified (current stage: ${parsed.stage})`,
    );
  }
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDefects = params.defects ? [...params.defects] : [...parsed.openDefects];
  const hasCriticalDefect = nextDefects.some((defect) => defect.severity === "critical");

  if (params.passed) {
    if (nextUnmet.length === 0 && !hasCriticalDefect) {
      const deliverableRevision = params.deliverableRevision ?? parsed.activeDraftRevision;
      return CreationJobReceiptSchema.parse({
        ...parsed,
        stage: "deliverable",
        playabilityVerified: true,
        visualReviewStatus: "visual_passed",
        ...(deliverableRevision !== undefined ? { deliverableRevision } : {}),
        unmetRequirements: [],
        openDefects: nextDefects,
        updatedAt: timestamp(params.now),
      });
    }
    // Visual frames passed review, but explicit user hard requirements or critical defects remain unmet.
    return CreationJobReceiptSchema.parse({
      ...parsed,
      stage: "stopped_with_gaps",
      playabilityVerified: true,
      visualReviewStatus: "visual_passed",
      deliverableRevision: undefined,
      unmetRequirements: nextUnmet,
      openDefects: nextDefects,
      updatedAt: timestamp(params.now),
    });
  }

  const canRefine = parsed.refinementRound < parsed.maxRefinementRounds;
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: canRefine ? "refining" : "stopped_with_gaps",
    playabilityVerified: true,
    visualReviewStatus: "visual_needs_refinement",
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    openDefects: nextDefects,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Starts the next targeted refinement round. If the job has already hit `maxRefinementRounds`,
 * transitions cleanly to `stopped_with_gaps` rather than silently looping past budget.
 */
export function advanceCreationJobRefinementRound(
  receipt: CreationJobReceipt,
  params: AdvanceRefinementRoundParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDefects = params.openDefects ? [...params.openDefects] : [...parsed.openDefects];
  const nextDraftRevision = params.activeDraftRevision ?? parsed.activeDraftRevision;

  if (parsed.refinementRound >= parsed.maxRefinementRounds) {
    return CreationJobReceiptSchema.parse({
      ...parsed,
      stage: "stopped_with_gaps",
      ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
      deliverableRevision: undefined,
      unmetRequirements: nextUnmet,
      openDefects: nextDefects,
      updatedAt: timestamp(params.now),
    });
  }

  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "refining",
    refinementRound: parsed.refinementRound + 1,
    visualReviewStatus: "visual_needs_refinement",
    ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    openDefects: nextDefects,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Explicitly stops a creation job while preserving the current playable draft and surfacing
 * every unmet user hard requirement / open visual defect honestly.
 */
export function stopCreationJobWithGaps(
  receipt: CreationJobReceipt,
  params: StopWithGapsParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
    ...(params.reason ? [params.reason] : []),
  ]);
  const nextDefects = params.openDefects ? [...params.openDefects] : [...parsed.openDefects];
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "stopped_with_gaps",
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    openDefects: nextDefects,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Produces an honest, user-facing stage/delivery summary separating playable drafts
 * from formal visual delivery and explicitly naming unmet hard requirements.
 */
export function describeCreationJobStatus(receipt: CreationJobReceipt): CreationJobStatusSummary {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const deliveryState = deriveVisualDeliveryState(parsed);
  const deliverable = isCreationJobDeliverable(parsed);
  const gapSuffixZh =
    parsed.unmetRequirements.length > 0
      ? `；未满足硬需求：${parsed.unmetRequirements.join("；")}`
      : "";
  const gapSuffixEn =
    parsed.unmetRequirements.length > 0
      ? `; unmet requirements: ${parsed.unmetRequirements.join("; ")}`
      : "";

  let summaryZh: string;
  let summaryEn: string;
  switch (parsed.stage) {
    case "workspace_ready":
      summaryZh = `工作台已就绪，正在构建首版可玩草稿${gapSuffixZh}`;
      summaryEn = `Workspace ready; building first playable draft${gapSuffixEn}`;
      break;
    case "playable_draft":
      summaryZh = `首版草稿已可玩（等待正式视觉评审）${gapSuffixZh}`;
      summaryEn = `Playable draft verified (pending formal visual review)${gapSuffixEn}`;
      break;
    case "visual_review":
      summaryZh = `可玩草稿已进入正式视觉评审（visual_review_pending）${gapSuffixZh}`;
      summaryEn = `Playable draft entered formal visual review (visual_review_pending)${gapSuffixEn}`;
      break;
    case "refining":
      summaryZh = `正在进行第 ${parsed.refinementRound}/${parsed.maxRefinementRounds} 轮视觉精修（待修复缺陷 ${parsed.openDefects.length} 项）${gapSuffixZh}`;
      summaryEn = `Refining candidate (round ${parsed.refinementRound}/${parsed.maxRefinementRounds}, ${parsed.openDefects.length} open defect(s))${gapSuffixEn}`;
      break;
    case "deliverable":
      summaryZh = `可玩性与正式视觉评审均已通过，可正式交付`;
      summaryEn = `Playability and formal visual review passed; ready for delivery`;
      break;
    case "stopped_with_gaps":
      summaryZh = `已保留当前可玩草稿并停止（存在未闭环缺口${parsed.unmetRequirements.length}项、未解决缺陷${parsed.openDefects.length}项）${gapSuffixZh}`;
      summaryEn = `Stopped with gaps while preserving active draft (${parsed.unmetRequirements.length} unmet requirement(s), ${parsed.openDefects.length} open defect(s))${gapSuffixEn}`;
      break;
  }

  return {
    stage: parsed.stage,
    deliveryState,
    deliverable,
    playabilityVerified: parsed.playabilityVerified,
    visualReviewStatus: parsed.visualReviewStatus,
    refinementRound: parsed.refinementRound,
    maxRefinementRounds: parsed.maxRefinementRounds,
    unmetRequirements: parsed.unmetRequirements,
    openDefects: parsed.openDefects,
    summaryZh,
    summaryEn,
  };
}

export function resolveCreationJobReceiptPath(projectDir: string): string {
  return path.join(projectDir, CREATION_JOB_RECEIPT_REL_PATH);
}

/**
 * Atomically persists a validated CreationJobReceipt to `<projectDir>/.pressmake/creation-job.json`.
 */
export async function saveCreationJobReceipt(
  projectDir: string,
  receipt: CreationJobReceipt,
): Promise<CreationJobReceipt> {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const receiptPath = resolveCreationJobReceiptPath(projectDir);
  await mkdir(path.dirname(receiptPath), { recursive: true });
  const tmpPath = `${receiptPath}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    await rename(tmpPath, receiptPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return parsed;
}

/**
 * Loads and validates `<projectDir>/.pressmake/creation-job.json`, returning `null` if absent.
 */
export async function loadCreationJobReceipt(
  projectDir: string,
): Promise<CreationJobReceipt | null> {
  const receiptPath = resolveCreationJobReceiptPath(projectDir);
  try {
    const raw = await readFile(receiptPath, "utf8");
    return CreationJobReceiptSchema.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Stateful, disk-persisted lifecycle manager for a project's active CreationJob receipt.
 */
export class CreationJobManager {
  private receipt: CreationJobReceipt;

  private constructor(
    private readonly projectDir: string,
    initial: CreationJobReceipt,
  ) {
    this.receipt = initial;
  }

  static async start(
    projectDir: string,
    params: CreateCreationJobParams,
  ): Promise<CreationJobManager> {
    const initial = createCreationJobReceipt(params);
    const saved = await saveCreationJobReceipt(projectDir, initial);
    return new CreationJobManager(projectDir, saved);
  }

  static async load(projectDir: string): Promise<CreationJobManager | null> {
    const loaded = await loadCreationJobReceipt(projectDir);
    return loaded ? new CreationJobManager(projectDir, loaded) : null;
  }

  getReceipt(): CreationJobReceipt {
    return this.receipt;
  }

  getStatus(): CreationJobStatusSummary {
    return describeCreationJobStatus(this.receipt);
  }

  async markPlayableDraft(params: MarkPlayableDraftParams = {}): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      markCreationJobPlayableDraft(this.receipt, params),
    );
    return this.receipt;
  }

  async enterVisualReview(params: EnterVisualReviewParams = {}): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      enterCreationJobVisualReview(this.receipt, params),
    );
    return this.receipt;
  }

  async recordVisualReviewOutcome(
    params: RecordVisualReviewOutcomeParams,
  ): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      recordCreationJobVisualReviewOutcome(this.receipt, params),
    );
    return this.receipt;
  }

  async advanceRefinementRound(
    params: AdvanceRefinementRoundParams = {},
  ): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      advanceCreationJobRefinementRound(this.receipt, params),
    );
    return this.receipt;
  }

  async stopWithGaps(params: StopWithGapsParams = {}): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      stopCreationJobWithGaps(this.receipt, params),
    );
    return this.receipt;
  }
}
