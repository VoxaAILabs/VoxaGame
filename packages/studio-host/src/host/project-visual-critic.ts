import type {
  AiRepairFeedback,
  CodingRunResult,
  PlaytestEvidence,
  TargetedRefinementPlan,
  VisualCriticVerdict,
} from "@pressmake/protocol";
import type { CandidateAdoptionHardGates } from "../director/creation-job.js";
import {
  clearProjectVisualCriticAdaptersForTest,
  setProjectVisualCriticAdapter,
  type VisualCriticModelAdapter,
} from "../verification/visual-critic.js";

export interface AgentTurnTargetedRefinementContext {
  readonly roundIndex: number;
  readonly maxRounds: number;
  readonly plan: TargetedRefinementPlan;
  /** Exact reviewed source for the next edit. baselineRevision remains the public CAS anchor. */
  readonly candidateSourceRev?: string;
  /** Private frame files are short lived. Hooks receive their verified pixels in critic order. */
  readonly reviewFrames?: readonly { label: string; dataUrl: string }[];
  readonly baselineVerdict: VisualCriticVerdict;
  readonly baselineRevision: number;
  readonly baselineEvidence?: PlaytestEvidence;
  readonly signal: AbortSignal;
}

export interface AgentTurnTargetedRefinementCandidate {
  /**
   * Isolated candidate workspace directory (MUST NOT equal the live canonical workspace).
   * Host builds, playtests, blinds-critiques, and commits this isolated workspace as a new
   * SQLite revision via CAS-guarded commit before projecting the CreationJob receipt.
   */
  readonly candidateWorkspaceDir: string;
  /** Required hard-gate attestation verified alongside real Host playtest for this candidate. */
  readonly hardGates?: CandidateAdoptionHardGates;
  readonly cleanup?: () => Promise<void>;
  readonly telemetry?: CodingRunResult;
  readonly repair?: (feedback: AiRepairFeedback, failedSourceRev: string) => Promise<CodingRunResult>;
  /** Optional summary recorded on the newly committed refinement revision. */
  readonly summary?: string;
  readonly onRejected?: (reason: string) => Promise<void> | void;
}

export interface AgentTurnVisualCriticConfig {
  readonly visualCriticAdapter: VisualCriticModelAdapter;
  readonly maxRefinementRounds?: number;
  readonly outputLocale?: "en-US" | "zh-CN";
  readonly onTargetedRefinementRound?: (
    context: AgentTurnTargetedRefinementContext,
  ) => Promise<AgentTurnTargetedRefinementCandidate | null>;
}

const visualCriticConfigByProject = new Map<string, AgentTurnVisualCriticConfig>();

/**
 * Registers an optional project-scoped multimodal blind visual critic adapter and
 * targeted refinement callback for `visual-review-v2` turns & ship checks without
 * altering offline defaults.
 */
export function registerVisualCriticForProject(
  projectId: string,
  config: AgentTurnVisualCriticConfig,
): void {
  visualCriticConfigByProject.set(projectId, config);
  setProjectVisualCriticAdapter(projectId, config.visualCriticAdapter);
}

export function unregisterVisualCriticForProject(projectId: string): void {
  visualCriticConfigByProject.delete(projectId);
  setProjectVisualCriticAdapter(projectId, undefined);
}

export function getProjectVisualCriticConfig(projectId: string): AgentTurnVisualCriticConfig | undefined {
  return visualCriticConfigByProject.get(projectId);
}

export function hasRegisteredVisualCritic(projectId: string): boolean {
  return Boolean(getProjectVisualCriticConfig(projectId)?.visualCriticAdapter);
}

export function clearProjectVisualCriticsForTest(): void {
  visualCriticConfigByProject.clear();
  clearProjectVisualCriticAdaptersForTest();
}
