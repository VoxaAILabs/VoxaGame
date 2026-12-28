import { authorStudy, isAuthorStudyPath } from "@pressmake/core/authoring";
import { LocalCasStore, createRestrictedWorkspaceOps, mediaPermissionDigest, permittedStageModel, stageModelPlan,
  type MediaJobJournal, type PaidMediaAuthorization } from "@pressmake/core";
import { executeUnifiedHostTool, generateModel3dWithJournal, resumeModel3dWithJournal,
  type GenerateModel3dWithJournalParams, type MediaJobJournalLike, type UnifiedHostGenerateModel3dArgs } from "@pressmake/agent";
import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import { modelFailure, providerFailure } from "./local-3d-failure.js";
import {
  AcpCodingSession,
  ClaudeCodeCodingSession,
  CodexCodingSession,
  CODEX_MEMORY_ISOLATION_VERSION,
  buildCodexDynamicToolSpecs,
  PiCodingSession,
  createConfiguredModelRuntime,
  StreamingSecretRedactor,
  assertProceduralAudioAuthorized,
  summarizeIntendedExternalAudioProvider,
  type AudioCapability,
  codexProjectPoolKey,
  formatUnifiedToolGuidance,
  getAcpAgentProfile,
  getAcpAgentProfileByProviderId,
  isLoopbackBaseUrl,
  listAcpAgentProfiles,
  redactAudioDiagnostics,
  redactSecrets,
  redactSessionSnapshot,
  resolveAudioIntentPolicy,
  resolveMediaCapabilitiesStatus,
  resolveProviderStageCapabilities,
  selectBestProviderForStage,
  type AudioIntentDecision,
  type ConfiguredStageProviderCandidate,
  type UnifiedAudioProviderInfo,
  type UnifiedHostToolCallbacks,
} from "@pressmake/agent";
import {
  LOCAL_3D_RESPONSE_LIMIT_BYTES,
  bootstrapPlayableHeader,
  Model3dGenerationRequestSchema, mediaDecision, CreationTimer, type StageModelScope,
  blockedMediaKinds,
  bootstrapRules,
  creationMediaPolicy,
  mediaBlocked,
  parseCreationConstraints,
  playableCheckRule,
  renderCreationRules,
  restrictCreationMediaPolicy,
  CodexProjectPermissionsSchema,
  DEFAULT_ACP_AGENT_SETTINGS,
  DEFAULT_ACP_SETTINGS,
  DEFAULT_CLAUDE_CODE_SETTINGS,
  DeepCreationStageIdSchema,
  MockSessionSnapshotSchema,
  ProviderStageCapabilitiesSchema,
  StageExecutionReceiptSchema,
  StageModelAssignmentSchema,
  assertHonestStageReceipts,
  truncateCreationDiagnostic,
  type AcpAgentSettings,
  type AiEngineMode,
  type AiRepairFeedback,
  type AiSettings,
  type BlenderAssetExecutor,
  type BlenderCapabilityReport,
  type CodingRunResult,
  type DeepCreationBudget,
  type DeepCreationStageId,
  type ProviderStageCapabilities,
  type RuntimeEvent,
  type StageExecutionReceipt,
  type StageModelAssignment,
} from "@pressmake/protocol";
import type { DesktopMediaExecutor } from "./media-execution.js";
import {
  projectAudioIntentNotice,
  projectAudioNoticeToRuntimeEvent,
} from "./audio-intent-notice.js";
import {
  detectManagedCloudGateway,
  findCachedByokModelMetadata,
  normalizeManagedGatewayUrl,
  redactRuntimeEvent,
  redactStructuredStrings,
  resolveDesktopToolSurface,
} from "./probe-and-diagnostics.js";
import { findCustomProvider, resolveLlmEndpoint } from "./settings-store.js";
import type {
  AgentAudioIntents,
  ByokModelCacheEntry,
  MainAgentTurnRequest,
  ProviderSessionHost,
  SessionBinding,
  ResolvedDesktopLlmEndpoint,
} from "./types.js";

const isAudioTool = (name: string): boolean => name === "pressmake_audio" ||
  name === "pressmake_generate_sfx" || name === "pressmake_generate_music" || name === "pressmake_generate_audio";

const BUILTIN_STAGE_BYOK_PROVIDERS = [
  "openai",
  "google",
  "anthropic",
  "deepseek",
  "openrouter",
] as const;

export interface DesktopStageCompletionEvidence {
  /** Verified SHA-256 hex digest of a real stage artifact (e.g. compiled GLB/manifest/candidate snapshot). */
  readonly artifactDigestHex?: string;
  /** Diagnostic only. Tool counts never establish completion. */
  readonly verifiedToolCount?: number;
  /** Diagnostic only. Tool names never establish completion. */
  readonly verifiedToolNames?: readonly string[];
  /** Explicit stage gate / critic / artifact verification pass proof. */
  readonly verificationPassed?: boolean;
  /** Turn execution mode (`plan` and `text` turns cannot complete an execution stage). */
  readonly turnMode?: "execute" | "plan" | "text";
  /** True when the stage paused cleanly at a checkpoint awaiting resume. */
  readonly paused?: boolean;
}

export interface DesktopStageRuntimeTelemetry {
  readonly actualProviderId?: string;
  readonly actualModelId?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly estimatedCostUsd?: number;
}

/** Desktop-only bindings. Secrets and authority never travel through tool arguments. */
export interface PaidModelSlot {
  authorization: PaidMediaAuthorization;
  config: GenerateModel3dWithJournalParams["config"];
  persistArtifact: NonNullable<GenerateModel3dWithJournalParams["persistArtifact"]>;
  readPersistedArtifact: NonNullable<GenerateModel3dWithJournalParams["readPersistedArtifact"]>;
  current: () => boolean;
}

export async function dispatchPaidModel(journal: MediaJobJournal, slot: PaidModelSlot, scope: StageModelScope,
  signal: AbortSignal, args?: UnifiedHostGenerateModel3dArgs) {
  const grant = Object.freeze({ ...slot.authorization });
  const { projectId, intentVersion } = grant;
  const plan = stageModelPlan(scope, grant.slot, { projectId, intentVersion });
  const check = () => {
    signal.throwIfAborted();
    if (!slot.current() || grant.kind !== "model3d" || grant.policyDigest !== scope.policyDigest ||
        grant.creationJobId !== scope.creationJobId || grant.outputPath !== plan.outputPath) {
      throw new Error("Expired paid model slot");
    }
  };
  check();
  const options = { journal, signal, persistArtifact: slot.persistArtifact, readPersistedArtifact: slot.readPersistedArtifact };
  if (!args) {
    const bound = journal.stageModel(projectId, scope, plan.operationId);
    if (!bound || bound.adoptedDigest) throw new Error("No authorized paid operation to resume");
    journal.assertPaidAuthorization(bound.job.jobId, grant);
    const result = await resumeModel3dWithJournal(options, bound.job.jobId, slot.config);
    check();
    journal.assertPaidAuthorization(result.job.jobId, grant);
    return result.outcome;
  }
  const { operationId, collectionOptions, artDirection: _art, signal: _signal, waitBudgetMs: _wait,
    referenceImage, ...request } = args;
  const stage = collectionOptions?.stageModel;
  if (!stage || operationId !== plan.operationId || stage.slot !== grant.slot || stage.revision !== scope.revision ||
      stage.casVersion !== scope.casVersion || stage.required !== scope.required ||
      (args.providerId && args.providerId !== grant.providerId) || (args.modelId && args.modelId !== grant.model)) {
    throw new Error("Mismatched paid model request");
  }
  // Use the provider's canonical request fingerprint and the journal's own SQLite
  // transaction. No mutation of the shared journal, even with overlapping slots.
  const scoped: MediaJobJournalLike = Object.create(journal);
  scoped.claimSubmission = input => {
    check();
    return journal.claimSubmission({ ...input, paidAuthorization: grant });
  };
  const result = await generateModel3dWithJournal({
    ...options, journal: scoped, config: slot.config, projectId, collectionOptions,
    request: Model3dGenerationRequestSchema.parse({
      ...request, idempotencyKey: operationId, providerId: grant.providerId, providerAccountId: grant.providerAccountId,
      modelId: grant.model, skipReferenceImage: true,
      ...(referenceImage ? { referenceImage: { mediaType: referenceImage.mediaType, bytesBase64: referenceImage.dataBase64 } } : {}),
    }),
  });
  check();
  journal.assertPaidAuthorization(result.job.jobId, grant);
  return result.outcome;
}

export interface DesktopStageRoutingRequest {
  readonly paidModelSlots?: readonly PaidModelSlot[];
  readonly probeStageBlender?: (signal?: AbortSignal) => Promise<BlenderCapabilityReport>;
  readonly produceStageAsset?: UnifiedHostToolCallbacks["produceStageAsset"];
  /** Active deep-creation stage being executed. */
  readonly stage: DeepCreationStageId;
  /** Optional explicit single-stage assignment override. */
  readonly stageAssignment?: StageModelAssignment;
  /** Optional explicit stage-to-provider/model overrides. */
  readonly stageAssignments?: Partial<Record<DeepCreationStageId, StageModelAssignment>>;
  /** Optional preferred provider/model hint (only honored if configured & stage-capable). */
  readonly preferredProviderId?: string;
  readonly preferredModelId?: string;
  /** Optional deep-creation budget boundary forwarded read-only to ACP sessions. */
  readonly deepCreationBudget?: DeepCreationBudget;
  /** Optional probed Blender capability report forwarded read-only to ACP sessions. */
  readonly blenderCapability?: BlenderCapabilityReport;
  /** Optional bounded stage prompt context built by StudioHost `buildStageBoundedContext`. */
  readonly boundedContextPrompt?: string;
  /** Optional pre-verified stage completion evidence supplied by host/orchestrator. */
  readonly completionEvidence?: DesktopStageCompletionEvidence;
  /** Optional verifier invoked after a settled turn to confirm real stage artifacts/verification before marking completed. */
  readonly verifyStageCompletion?: (ctx: {
    readonly stage: DeepCreationStageId;
    readonly result: CodingRunResult;
    readonly observedTools: readonly string[];
  }) => Promise<DesktopStageCompletionEvidence | null | undefined> | DesktopStageCompletionEvidence | null | undefined;
  /** Optional callback invoked when the stage execution receipt is finalized. */
  readonly onStageReceipt?: (receipt: StageExecutionReceipt) => void;
}

export interface ResolvedDesktopStageSessionTarget {
  readonly stage: DeepCreationStageId;
  readonly engine: AiEngineMode;
  readonly providerId: string;
  readonly modelId: string;
  readonly assignment: StageModelAssignment;
  readonly byokEndpoint?: ResolvedDesktopLlmEndpoint;
  readonly byokApiKey?: string;
  readonly acpAgentId?: string;
}

export type DesktopStageResolutionResult =
  | {
      readonly ok: true;
      readonly target: ResolvedDesktopStageSessionTarget;
    }
  | {
      readonly ok: false;
      readonly stage: DeepCreationStageId;
      readonly status: "skipped_unmet";
      readonly unmetNote: string;
      readonly receipt: StageExecutionReceipt;
    };

export type DesktopAgentTurnResult = CodingRunResult & {
  readonly stageReceipt?: StageExecutionReceipt;
  readonly stageAssignment?: StageModelAssignment;
};

function matchesManagedGatewayUrl(
  settings: AiSettings,
  baseUrl?: string,
): boolean {
  if (!baseUrl) return false;
  const managedGateway = detectManagedCloudGateway(settings);
  return Boolean(
    managedGateway.configured &&
      managedGateway.gatewayUrl &&
      normalizeManagedGatewayUrl(baseUrl) === managedGateway.gatewayUrl,
  );
}

function isKeylessByokAllowed(settings: AiSettings, baseUrl?: string): boolean {
  return Boolean(
    (baseUrl && isLoopbackBaseUrl(baseUrl)) || matchesManagedGatewayUrl(settings, baseUrl),
  );
}

function meetsDesktopStageRequirement(
  stage: DeepCreationStageId,
  capabilities: ProviderStageCapabilities,
): boolean {
  switch (stage) {
    case "bootstrap-playable":
    case "targeted-refinement":
    case "final-ship-gate":
      return capabilities.coding && capabilities.toolCalling;
    case "asset-production":
      return capabilities.blenderScripting && capabilities.coding && capabilities.toolCalling;
    case "visual-critic":
      return capabilities.multimodalVision;
  }
}

/**
 * Collects ONLY real, enabled, and credential/CLI-configured LLM provider candidates from Desktop
 * `AiSettings` and stored credentials. Never fabricates unconfigured providers.
 */
export function collectConfiguredDesktopStageCandidates(params: {
  settings: AiSettings;
  configuredProviders: readonly string[];
  byokModelsCache?: Map<string, ByokModelCacheEntry>;
  credentialsUnreadable?: boolean;
}): ConfiguredStageProviderCandidate[] {
  const { settings, byokModelsCache, credentialsUnreadable = false } = params;
  const configuredSet = new Set(params.configuredProviders);
  const candidates: ConfiguredStageProviderCandidate[] = [];
  const activeByokProviderId =
    settings.activeEngine === "pi-byok" ? resolveLlmEndpoint(settings).providerId : null;

  // 1. Local CLI engines (only when explicitly enabled in settings)
  if (settings.codex.enabled && settings.providers?.["codex-cli"]?.enabled !== false) {
    candidates.push({
      providerId: "codex-cli",
      modelId: settings.codex.modelId?.trim() || "default",
      available: true,
      connected: true,
      enabled: true,
      engine: "codex-cli",
      isActiveDefault: settings.activeEngine === "codex-cli",
    });
  }

  const claudeCfg = {
    ...DEFAULT_CLAUDE_CODE_SETTINGS,
    ...(settings.claudeCode ?? {}),
  };
  if (claudeCfg.enabled && settings.providers?.["claude-code"]?.enabled !== false) {
    candidates.push({
      providerId: "claude-code",
      modelId: claudeCfg.modelId?.trim() || "default",
      available: true,
      connected: true,
      enabled: true,
      engine: "claude-code",
      isActiveDefault: settings.activeEngine === "claude-code",
    });
  }

  const acpSettings = settings.acp ?? DEFAULT_ACP_SETTINGS;
  for (const profile of listAcpAgentProfiles()) {
    const agentCfg: AcpAgentSettings = {
      ...DEFAULT_ACP_AGENT_SETTINGS,
      ...(acpSettings.agents?.[profile.id] ?? {}),
    };
    if (agentCfg.enabled && settings.providers?.[profile.providerId]?.enabled !== false) {
      candidates.push({
        providerId: profile.providerId,
        modelId: agentCfg.modelId?.trim() || "default",
        available: true,
        connected: true,
        enabled: true,
        engine: "acp-cli",
        isActiveDefault:
          settings.activeEngine === "acp-cli" &&
          (acpSettings.activeAgentId || "antigravity") === profile.id,
      });
    }
  }

  // 2. Built-in BYOK providers with real credentials or keyless local/managed endpoints
  for (const providerId of BUILTIN_STAGE_BYOK_PROVIDERS) {
    if (settings.providers?.[providerId]?.enabled === false) continue;
    const endpoint = resolveLlmEndpoint(settings, { providerId });
    const keyless = isKeylessByokAllowed(settings, endpoint.baseUrl);
    const hasSecret = !credentialsUnreadable && configuredSet.has(providerId);
    if (!hasSecret && !keyless) continue;
    const cachedMeta = byokModelsCache
      ? findCachedByokModelMetadata(byokModelsCache, endpoint.presetId, endpoint.providerId, endpoint.modelId)
      : undefined;
    candidates.push({
      providerId: endpoint.providerId,
      modelId: endpoint.modelId,
      available: true,
      connected: true,
      enabled: true,
      engine: "pi-byok",
      ...(cachedMeta?.supportsImages !== undefined ? { supportsImages: cachedMeta.supportsImages } : {}),
      isActiveDefault: activeByokProviderId === endpoint.providerId,
    });
  }

  // 3. Legacy custom-openai BYOK preset if configured
  if (settings.byok.presetId === "custom-openai" && settings.byok.providerId === "custom-openai") {
    const endpoint = resolveLlmEndpoint(settings, { presetId: "custom-openai", providerId: "custom-openai" });
    const keyless = isKeylessByokAllowed(settings, endpoint.baseUrl);
    const hasSecret = !credentialsUnreadable && configuredSet.has("custom-openai");
    if (hasSecret || keyless) {
      const cachedMeta = byokModelsCache
        ? findCachedByokModelMetadata(byokModelsCache, endpoint.presetId, endpoint.providerId, endpoint.modelId)
        : undefined;
      candidates.push({
        providerId: "custom-openai",
        modelId: endpoint.modelId,
        available: true,
        connected: true,
        enabled: true,
        engine: "pi-byok",
        ...(cachedMeta?.supportsImages !== undefined ? { supportsImages: cachedMeta.supportsImages } : {}),
        isActiveDefault: activeByokProviderId === "custom-openai",
      });
    }
  }

  // 4. User-added custom LLM providers
  for (const custom of settings.customProviders ?? []) {
    if (custom.enabled === false) continue;
    if (!custom.capabilities.includes("llm")) continue;
    const endpoint = resolveLlmEndpoint(settings, { providerId: custom.id });
    const keyless = isKeylessByokAllowed(settings, endpoint.baseUrl);
    const hasSecret = !credentialsUnreadable && configuredSet.has(custom.id);
    if (!hasSecret && !keyless) continue;
    const cachedMeta = byokModelsCache
      ? findCachedByokModelMetadata(byokModelsCache, endpoint.presetId, endpoint.providerId, endpoint.modelId)
      : undefined;
    candidates.push({
      providerId: custom.id,
      modelId: endpoint.modelId,
      available: true,
      connected: true,
      enabled: true,
      engine: "pi-byok",
      customProvider: custom,
      ...(cachedMeta?.supportsImages !== undefined ? { supportsImages: cachedMeta.supportsImages } : {}),
      isActiveDefault: activeByokProviderId === custom.id,
    });
  }

  return candidates;
}

function buildSkippedUnmetStageReceipt(
  stage: DeepCreationStageId,
  unmetNote: string,
  assignedProviderId = "unassigned",
  assignedModelId = "unassigned",
): StageExecutionReceipt {
  return StageExecutionReceiptSchema.parse({
    stage,
    status: "skipped_unmet",
    assignedProviderId,
    assignedModelId,
    wallTimeMs: 0,
    unmetNote: truncateCreationDiagnostic(unmetNote),
    updatedAtIso: new Date().toISOString(),
  });
}

/**
 * Resolves the concrete Desktop provider/engine/model session target for a given `DeepCreationStageId`
 * strictly from configured credentials and `resolveProviderStageCapabilities`. Never silently falls
 * back to a non-multimodal provider for `visual-critic` or fabricates unconfigured credentials.
 */
export async function resolveDesktopStageSessionTarget(params: {
  host: Pick<ProviderSessionHost, "getAiSecret" | "byokModelsCache">;
  settings: AiSettings;
  stage: DeepCreationStageId;
  configuredProviders: readonly string[];
  credentialsUnreadable?: boolean;
  stageAssignments?: Partial<Record<DeepCreationStageId, StageModelAssignment>>;
  preferredProviderId?: string;
  preferredModelId?: string;
}): Promise<DesktopStageResolutionResult> {
  const stage = DeepCreationStageIdSchema.parse(params.stage);
  const candidates = collectConfiguredDesktopStageCandidates({
    settings: params.settings,
    configuredProviders: params.configuredProviders,
    byokModelsCache: params.host.byokModelsCache,
    ...(params.credentialsUnreadable !== undefined
      ? { credentialsUnreadable: params.credentialsUnreadable }
      : {}),
  });
  const candidatesByProvider = new Map(candidates.map((c) => [c.providerId, c]));

  const tryExplicitChoice = (
    providerId: string,
    modelId: string | undefined,
    fallback?: { providerId: string; modelId: string },
  ): StageModelAssignment | null => {
    const candidate = candidatesByProvider.get(providerId.trim());
    if (!candidate) return null;
    const effectiveModelId = modelId?.trim() || candidate.modelId || "default";
    const resolvedCaps = ProviderStageCapabilitiesSchema.parse(
      resolveProviderStageCapabilities(candidate.providerId, effectiveModelId, {
        ...(candidate.customProvider ? { customProvider: candidate.customProvider } : {}),
        ...(candidate.supportsImages !== undefined ? { supportsImages: candidate.supportsImages } : {}),
      }),
    );
    if (!meetsDesktopStageRequirement(stage, resolvedCaps)) {
      return null;
    }
    return StageModelAssignmentSchema.parse({
      stage,
      providerId: candidate.providerId,
      modelId: effectiveModelId,
      capabilities: resolvedCaps,
      ...(fallback
        ? { fallbackProviderId: fallback.providerId, fallbackModelId: fallback.modelId }
        : {}),
    });
  };

  let assignment: StageModelAssignment | null = null;
  const explicitOverride = params.stageAssignments?.[stage];
  if (explicitOverride) {
    assignment = tryExplicitChoice(
      explicitOverride.providerId,
      explicitOverride.modelId,
      explicitOverride.fallbackProviderId && explicitOverride.fallbackModelId
        ? {
            providerId: explicitOverride.fallbackProviderId,
            modelId: explicitOverride.fallbackModelId,
          }
        : undefined,
    );
    if (!assignment && explicitOverride.fallbackProviderId && explicitOverride.fallbackModelId) {
      assignment = tryExplicitChoice(
        explicitOverride.fallbackProviderId,
        explicitOverride.fallbackModelId,
      );
    }
  }

  if (!assignment && params.preferredProviderId) {
    assignment = tryExplicitChoice(params.preferredProviderId, params.preferredModelId);
  }

  if (!assignment) {
    assignment = selectBestProviderForStage(stage, candidates);
  }

  if (!assignment) {
    const unmetNote =
      stage === "visual-critic"
        ? "未配置具备多模态视觉能力的可用服务商，已按策略跳过 visual-critic（禁止回退到纯文本模型或伪造通过）。"
        : `未找到满足阶段 "${stage}" 能力要求的已配置服务商，请先在「设置 → 服务商」配置并启用对应模型。`;
    const receipt = buildSkippedUnmetStageReceipt(
      stage,
      unmetNote,
      explicitOverride?.providerId ?? params.preferredProviderId ?? "unassigned",
      explicitOverride?.modelId ?? params.preferredModelId ?? "unassigned",
    );
    return {
      ok: false,
      stage,
      status: "skipped_unmet",
      unmetNote,
      receipt,
    };
  }

  // Bind assignment to its concrete Desktop execution engine and verify live secret for BYOK
  if (assignment.providerId === "codex-cli") {
    return {
      ok: true,
      target: {
        stage,
        engine: "codex-cli",
        providerId: assignment.providerId,
        modelId: assignment.modelId,
        assignment,
      },
    };
  }
  if (assignment.providerId === "claude-code") {
    return {
      ok: true,
      target: {
        stage,
        engine: "claude-code",
        providerId: assignment.providerId,
        modelId: assignment.modelId,
        assignment,
      },
    };
  }
  const acpProfile = getAcpAgentProfileByProviderId(assignment.providerId);
  if (acpProfile) {
    return {
      ok: true,
      target: {
        stage,
        engine: "acp-cli",
        providerId: assignment.providerId,
        modelId: assignment.modelId,
        assignment,
        acpAgentId: acpProfile.id,
      },
    };
  }

  const byokEndpoint = resolveLlmEndpoint(params.settings, {
    providerId: assignment.providerId,
    modelId: assignment.modelId,
  });
  const byokApiKey = (await params.host.getAiSecret(byokEndpoint.providerId))?.trim() || "";
  const keylessAllowed = isKeylessByokAllowed(params.settings, byokEndpoint.baseUrl);
  if (!byokApiKey && !keylessAllowed) {
    const unmetNote = `阶段 "${stage}" 分配的服务商 "${byokEndpoint.providerId}" 缺少可用 API Key，已中止且未静默回退。`;
    const receipt = buildSkippedUnmetStageReceipt(
      stage,
      unmetNote,
      assignment.providerId,
      assignment.modelId,
    );
    return {
      ok: false,
      stage,
      status: "skipped_unmet",
      unmetNote,
      receipt,
    };
  }

  return {
    ok: true,
    target: {
      stage,
      engine: "pi-byok",
      providerId: byokEndpoint.providerId,
      modelId: byokEndpoint.modelId,
      assignment,
      byokEndpoint,
      byokApiKey,
    },
  };
}

function isValidSha256Digest(value: string | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value.trim());
}

function sanitizeActualRuntimeId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const lowered = trimmed.toLowerCase();
  if (lowered === "unassigned" || lowered === "default" || lowered === "unknown") {
    return undefined;
  }
  return trimmed;
}

function hasVerifiedStageCompletionEvidence(
  stage: DeepCreationStageId,
  evidence: DesktopStageCompletionEvidence | undefined,
  result: CodingRunResult | undefined,
): boolean {
  if (!evidence) return false;
  if (evidence.turnMode === "plan" || evidence.turnMode === "text") return false;
  if (result?.plan || result?.questionnaire) return false;
  if (stage === "visual-critic" || stage === "final-ship-gate") return evidence.verificationPassed === true;
  return isValidSha256Digest(evidence.artifactDigestHex) || evidence.verificationPassed === true;
}

/**
 * Builds an honest, schema-validated `StageExecutionReceipt` recording assigned vs real runtime
 * provider/model telemetry (never fabricating `actualProviderId`/`actualModelId` from planned
 * assignment and never marking plain text/plan replies as `"completed"` without real evidence).
 */
export function buildStageExecutionReceipt(params: {
  stage: DeepCreationStageId;
  assignment: StageModelAssignment;
  result?: CodingRunResult;
  wallTimeMs: number;
  status?: StageExecutionReceipt["status"];
  unmetNote?: string;
  artifactDigestHex?: string;
  evidence?: DesktopStageCompletionEvidence;
  runtimeTelemetry?: DesktopStageRuntimeTelemetry;
}): StageExecutionReceipt {
  const safeWallTimeMs = Number.isFinite(params.wallTimeMs)
    ? Math.max(0, Math.round(params.wallTimeMs))
    : 0;
  const result = params.result;
  const telemetry = params.runtimeTelemetry;
  // Strictly read actualProviderId / actualModelId from real runtime telemetry or returned result;
  // never backfill from `assignment.providerId` / `assignment.modelId`.
  const actualProviderId = sanitizeActualRuntimeId(
    telemetry?.actualProviderId ?? (result ? result.provider : undefined),
  );
  const actualModelId = sanitizeActualRuntimeId(
    telemetry?.actualModelId ?? (result ? result.modelId : undefined),
  );

  const effectiveDigest = isValidSha256Digest(params.artifactDigestHex)
    ? params.artifactDigestHex.trim()
    : isValidSha256Digest(params.evidence?.artifactDigestHex)
      ? params.evidence!.artifactDigestHex!.trim()
      : undefined;
  const mergedEvidence: DesktopStageCompletionEvidence | undefined =
    params.evidence || effectiveDigest
      ? {
          ...(params.evidence ?? {}),
          ...(effectiveDigest ? { artifactDigestHex: effectiveDigest } : {}),
        }
      : undefined;

  let unmetNote = params.unmetNote?.trim() || undefined;
  let status: StageExecutionReceipt["status"];
  if (params.status && params.status !== "completed") {
    status = params.status;
  } else if (mergedEvidence?.paused) {
    status = "paused";
  } else if (!result) {
    status = "failed";
  } else if (result.cancelled || result.disposition === "cancelled") {
    status = "cancelled";
  } else if (!result.errorMessage && result.settled && result.disposition === "settled") {
    if (hasVerifiedStageCompletionEvidence(params.stage, mergedEvidence, result)) {
      status = "completed";
    } else {
      status = "pending";
      if (!unmetNote && (mergedEvidence?.turnMode === "plan" || result.plan || result.questionnaire)) {
        unmetNote = `阶段 "${params.stage}" 仅输出计划或询问内容，未产生已落盘产物或验证证明，未标记为 completed。`;
      } else if (!unmetNote && !mergedEvidence?.verifiedToolCount) {
        // The worker may still commit shell edits, or bind the critic's verdict to the frames.
        unmetNote = `阶段 "${params.stage}" 待宿主核验本轮产物或阶段证明。`;
      }
    }
  } else {
    status = "failed";
    if (!unmetNote && result.errorMessage?.trim()) {
      unmetNote = result.errorMessage;
    }
  }

  // Never emit a dishonest "completed" receipt lacking both actualModelId and wallTimeMs > 0
  if (status === "completed" && !actualModelId && safeWallTimeMs === 0) {
    status = "failed";
    unmetNote ??= `阶段 "${params.stage}" 缺少真实运行期模型遥测与执行耗时，拒绝标记为 completed。`;
  }

  const inputTokensRaw = telemetry?.inputTokens ?? result?.inputTokens;
  const outputTokensRaw = telemetry?.outputTokens ?? result?.outputTokens;
  const costUsdRaw = telemetry?.estimatedCostUsd ?? result?.costUsd;

  const receipt = StageExecutionReceiptSchema.parse({
    stage: params.stage,
    status,
    assignedProviderId: params.assignment.providerId,
    assignedModelId: params.assignment.modelId,
    ...(actualProviderId ? { actualProviderId } : {}),
    ...(actualModelId ? { actualModelId } : {}),
    ...(typeof inputTokensRaw === "number" && Number.isFinite(inputTokensRaw)
      ? { inputTokens: Math.max(0, Math.round(inputTokensRaw)) }
      : {}),
    ...(typeof outputTokensRaw === "number" && Number.isFinite(outputTokensRaw)
      ? { outputTokens: Math.max(0, Math.round(outputTokensRaw)) }
      : {}),
    ...(typeof costUsdRaw === "number" && Number.isFinite(costUsdRaw) && costUsdRaw >= 0
      ? { estimatedCostUsd: costUsdRaw }
      : {}),
    wallTimeMs: safeWallTimeMs,
    ...(effectiveDigest ? { artifactDigestHex: effectiveDigest } : {}),
    ...(unmetNote ? { unmetNote: truncateCreationDiagnostic(unmetNote) } : {}),
    updatedAtIso: new Date().toISOString(),
  });
  assertHonestStageReceipts([receipt]);
  return receipt;
}

type Continuity = NonNullable<StageExecutionReceipt["continuity"]>;
const sessionBindings = new WeakMap<CodexCodingSession, SessionBinding>();
const hashBinding = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function checkSessionBinding(previous: SessionBinding | undefined, requested: SessionBinding): Continuity {
  if (!previous) return "missing_identity";
  if (previous.revision !== requested.revision) return "revision_changed";
  if (previous.identity !== requested.identity) return "provider_changed";
  if (previous.workspace !== requested.workspace) return "workspace_changed";
  if (previous.isolation !== requested.isolation) return "isolation_changed";
  if (previous.tools !== requested.tools) return "tools_changed";
  return "continued";
}

// Called only for a private worker repair with a matching one-use Main
// snapshot. Older hosts put the seal in its own diagnostic entry. No part of
// the prompt, summary, console text or model transcript is searched for it.
function matchesRepairSeal(feedback: AiRepairFeedback, digest: string): boolean {
  const typed = feedback.candidateSourceDigest;
  if (typed !== undefined && typed !== digest) return false;
  const seals = feedback.details.filter(line => /^\s*candidateSourceDigest\s*=/i.test(line));
  if (!seals.length) return typed === digest;
  return seals.length === 1 && seals[0] === "candidateSourceDigest=" + digest;
}

type ChatDeps = Pick<ProviderSessionHost, "getAiSecret" | "byokModelsCache"> & {
  probeCodex(): Promise<import("@pressmake/protocol").CodexDiscoveryStatus>;
  probeClaudeCode(): Promise<import("@pressmake/protocol").ClaudeCodeDiscoveryStatus>;
  probeAcpAgent(opts: { agentId: string }): Promise<import("@pressmake/protocol").AcpDiscoveryStatus>;
};

async function chatEndpoint(settings: AiSettings, host: Pick<ChatDeps, "getAiSecret">) {
  const endpoint = resolveLlmEndpoint(settings);
  const custom = findCustomProvider(settings, endpoint.providerId);
  if (custom?.enabled === false || settings.providers?.[endpoint.providerId]?.enabled === false) {
    throw new Error("服务商已停用，请在「设置 → 服务商」中启用后再使用。");
  }
  const key = (await host.getAiSecret(endpoint.providerId))?.trim() || "";
  if (!key && !(endpoint.baseUrl && isLoopbackBaseUrl(endpoint.baseUrl)) &&
      !matchesManagedGatewayUrl(settings, endpoint.baseUrl)) {
    throw new Error("尚未配置 " + endpoint.providerId + " 的 API Key，请在设置中连接对话模型。");
  }
  return { endpoint, key };
}

function chatCli(settings: AiSettings) {
  const acp = settings.acp ?? DEFAULT_ACP_SETTINGS;
  const agentId = acp.activeAgentId || DEFAULT_ACP_SETTINGS.activeAgentId;
  return {
    codex: settings.codex, claude: { ...DEFAULT_CLAUDE_CODE_SETTINGS, ...settings.claudeCode },
    agentId, acp: { ...DEFAULT_ACP_AGENT_SETTINGS, ...acp.agents[agentId] },
  };
}

export interface LocalChatRoute {
  modelProvider?: AiEngineMode;
  reasoningEffort?: string | undefined;
  fingerprint: string;
  info: import("@pressmake/protocol").Local3dModel;
  create: (dir: string, tmp: string) => import("@pressmake/protocol").CodingSession;
}

/** Resolve only the active conversation configuration. A failed check never selects another route. */
export async function resolveLocalChat(settings: AiSettings, deps: ChatDeps): Promise<LocalChatRoute> {
  const engine = settings.activeEngine;
  const { codex, claude, acp, agentId } = chatCli(settings);
  const reasoningEffort = engine === "codex-cli" ? codex.reasoningEffort : engine === "claude-code" ? claude.effort
    : engine === "acp-cli" ? acp.effort : settings.byok.thinkingLevel;
  const route = (id: string, supportsInlineImages: boolean, identity: unknown, create: LocalChatRoute["create"],
    modelDataLocality: "local" | "remote" | "unknown" = "remote"): LocalChatRoute => ({
    fingerprint: hashBinding([engine, id, identity, supportsInlineImages]), create, modelProvider: engine, reasoningEffort,
    info: { activeModelLabel: id, modelDataLocality, supportsInlineImages },
  });
  const unavailable = () => new Error("NO_CHAT_MODEL");
  const checkSignIn = (status: { found: boolean; compatible: boolean; signedIn: boolean }) => {
    if (status.found && status.compatible && !status.signedIn) throw new Error("NO_CHAT_MODEL: not signed in");
  };
  if (settings.providers?.[engine]?.enabled === false) throw unavailable();
  if (engine === "codex-cli") {
    if (!codex.enabled) throw unavailable();
    const status = await deps.probeCodex();
    checkSignIn(status);
    const model = status.models.find(m => codex.modelId ? m.id === codex.modelId : m.isDefault);
    if (!status.found || !status.compatible || !status.signedIn || !model ||
        (codex.reasoningEffort && model.reasoningEfforts.length && !model.reasoningEfforts.includes(codex.reasoningEffort))) throw unavailable();
    return route(model.id, model.supportsImages === true,
      [status.accountEmail, status.realPath, codex.binaryPath, codex.reasoningEffort, codex.serviceTier],
      (_, tmp) => new CodexCodingSession({ isolatedText: true, sandboxBaseDir: tmp, modelId: model.id,
        ...(codex.binaryPath ? { binaryPath: codex.binaryPath } : {}),
        ...(codex.reasoningEffort ? { reasoningEffort: codex.reasoningEffort } : {}),
        ...(codex.serviceTier ? { serviceTier: codex.serviceTier } : {}),
        imageGenerationEnabled: false, shellNetworkMode: "disabled", allowedMcpServers: [], webSearchMode: "disabled" }));
  }
  if (engine === "claude-code") {
    if (!claude.enabled) throw unavailable();
    const status = await deps.probeClaudeCode();
    checkSignIn(status);
    const id = claude.modelId;
    if (!id) throw unavailable();
    if (!status.found || !status.compatible || !status.signedIn || !status.models.some(m => m.id === id)) throw unavailable();
    return route(id, false, [status.realPath, status.accountEmail, claude], () =>
      new ClaudeCodeCodingSession({ isolatedText: true, modelId: id, permissionMode: "default",
        ...(claude.binaryPath ? { binaryPath: claude.binaryPath } : {}), ...(claude.effort ? { effort: claude.effort } : {}) }));
  }
  if (engine === "acp-cli") {
    const profile = getAcpAgentProfile(agentId);
    if (!profile || !acp.enabled || settings.providers?.[profile.providerId]?.enabled === false) throw unavailable();
    const status = await deps.probeAcpAgent({ agentId });
    checkSignIn(status);
    const model = status.models.find(m => m.id === (acp.modelId || status.currentModelId));
    if (!status.found || !status.compatible || !status.signedIn || status.agentId !== agentId || !model ||
        (acp.effort && model.reasoningEfforts.length && !model.reasoningEfforts.includes(acp.effort))) throw unavailable();
    return route(model.id, status.supportsImages, [status.realPath, agentId, acp], (_,tmp) =>
      new AcpCodingSession({ isolatedText: true, sandbox: true, agentId, modelId: model.id, runtimeStateDir: tmp,
        ...(acp.binaryPath ? { binaryPath: acp.binaryPath } : {}), ...(acp.effort ? { effort: acp.effort } : {}) }));
  }
  const { endpoint: e, key } = await chatEndpoint(settings, deps);
  if (!e.modelId || e.modelId === "default") throw unavailable();
  const cache = deps.byokModelsCache.get([e.providerId,e.presetId,e.baseUrl ?? "",e.apiProtocol,key ? "key" : "nokey"].join(":"));
  const meta = cache && cache.expiresAt > Date.now() ? cache.result.models.find(m => m.id === e.modelId) : undefined;
  const direct = e.isCustomProvider || (e.allowBaseUrlOverride && e.baseUrl);
  const cfg = { ...(direct ? {} : { presetId: e.presetId }), providerId: e.providerId, modelId: e.modelId,
    ...(e.baseUrl ? { baseUrl: e.baseUrl } : {}), apiProtocol: e.apiProtocol, ...(key ? { apiKey: key } : {}),
    ...(meta ? { modelMetadata: meta } : {}) };
  const { runtime, model } = await createConfiguredModelRuntime(cfg);
  if (model.id !== e.modelId) throw unavailable();
  return route(e.modelId, meta?.supportsImages === true && model.input.includes("image"),
    [e, key, settings.byok.thinkingLevel], dir => new PiCodingSession({
      cwd: dir, isolatedText: true, provider: e.providerId, modelId: e.modelId, modelRuntime: runtime, model,
      ...(meta ? { modelMetadata: meta } : {}), retrySettings: { enabled: false },
      ...(settings.byok.thinkingLevel ? { thinkingLevel: settings.byok.thinkingLevel } : {}),
    }), e.baseUrl && isLoopbackBaseUrl(e.baseUrl) ? "local" : "remote");
}

export async function runLocalChat(route: LocalChatRoute, params: MainAgentTurnRequest, signal: AbortSignal,
  secrets: string[]): Promise<DesktopAgentTurnResult> {
  const r = params.request;
  if (params.purpose !== "local-3d" || !params.turnToken || r.mode !== "text" || params.initialSnapshot ||
      params.stageRouting || r.stageRouting || r.skills || r.repairFeedback || r.stageScreenshotDataUrl || params.toolSurface ||
      !r.privateTmpDir || r.workspaceDir !== params.workspaceDir || r.command.projectId !== params.project.projectId ||
      (r.userAttachments?.length && (!route.info.supportsInlineImages || r.userAttachments.length !== 1))) {
    throw modelFailure(route, { modelSubreason: "invalid_isolated_request" });
  }
  signal.throwIfAborted();
  const controller = new AbortController();
  let size = 0;
  let pendingSurrogate = "";
  let session: import("@pressmake/protocol").CodingSession | undefined;
  let blocked: "forbidden_tool_item" | "response_limit" | undefined;
  let primaryFailure = false;
  const failure = (error: unknown, result?: CodingRunResult) => {
    signal.throwIfAborted();
    if (blocked) return modelFailure(route, { modelSubreason: blocked, outputBytes: size });
    const exit = session instanceof CodexCodingSession
      ? session.getLastRunTelemetry().processExits.findLast(item => item.role === "codex-app-server") : undefined;
    return providerFailure(error, route, exit ? { code: exit.exitCode, signal: exit.signal } : result?.processExit,
      Math.max(size, Buffer.byteLength(result?.finalText ?? "")));
  };
  try {
    session = route.create(r.workspaceDir, r.privateTmpDir);
    const result = await session.run({ ...r, signal: AbortSignal.any([signal, controller.signal]) }, event => {
      if (blocked) return;
      if (event.type === "tool_started" || event.type === "tool_finished") blocked = "forbidden_tool_item";
      if (event.type === "assistant_delta") {
        // A split UTF-16 surrogate pair must count as one UTF-8 character.
        const chunk = pendingSurrogate + event.text;
        const last = chunk.charCodeAt(chunk.length - 1);
        pendingSurrogate = last >= 0xd800 && last <= 0xdbff ? chunk.slice(-1) : "";
        size += Buffer.byteLength(pendingSurrogate ? chunk.slice(0, -1) : chunk);
        if (size > LOCAL_3D_RESPONSE_LIMIT_BYTES) blocked = "response_limit";
      }
      if (blocked) controller.abort();
    });
    signal.throwIfAborted();
    const outputBytes = Buffer.byteLength(result.finalText);
    if (outputBytes > LOCAL_3D_RESPONSE_LIMIT_BYTES) {
      throw modelFailure(route, { modelSubreason: "response_limit", outputBytes });
    }
    if (blocked || result.disposition !== "settled" || !result.settled || result.errorMessage || result.cancelled) {
      throw failure(result.errorMessage, result);
    }
    if (result.modelId !== route.info.activeModelLabel) throw modelFailure(route, { modelSubreason: "route_pin_changed" });
    if (!result.finalText.trim()) throw modelFailure(route, { modelSubreason: "empty_response", outputBytes });
    // This private response is executable source. Log scrubbers must never rewrite or veto it.
    if (secrets.some(secret => secret.length >= 16 && result.finalText.includes(secret))) {
      throw modelFailure(route, { modelSubreason: "secret_redaction_blocked", outputBytes });
    }
    return { attemptId: result.attemptId, provider: result.provider, modelId: result.modelId,
      disposition: "settled", settled: true, cancelled: false, finalText: result.finalText,
      inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd: result.costUsd,
      snapshot: MockSessionSnapshotSchema.parse({ formatVersion: 1, adapterKind: "mock", provider: result.provider,
        modelId: result.modelId, headerJson: "{}", entriesJson: "[]", activeLeafId: null, savedAt: new Date().toISOString() }) };
  } catch (error) {
    primaryFailure = true;
    throw failure(error);
  } finally {
    try { await session?.awaitSettled(r.attemptId); }
    catch (error) { if (!primaryFailure) throw failure(error); }
  }
}

export async function runDesktopAgentTurn(
  host: ProviderSessionHost,
  mediaExecutor: DesktopMediaExecutor,
  params: MainAgentTurnRequest,
  onEvent: (event: RuntimeEvent) => void,
  signal: AbortSignal,
  playSession?: UnifiedHostToolCallbacks["playSession"],
  playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
  stageRouting?: DesktopStageRoutingRequest,
): Promise<DesktopAgentTurnResult> {
  if (params.purpose) throw new Error("Private job requires a pinned isolated route");
  const { command } = params.request;
  const legacyPrompt = !params.request.mediaPolicy && command && "prompt" in command ? command.prompt : "";
  const incomingPolicy = creationMediaPolicy(legacyPrompt, {
    prior: params.project.mediaPolicy,
    approvedRules: [...(params.request.mediaPolicy?.rules ?? []), ...(params.request.blockedMediaKinds ?? []).filter(source => !mediaBlocked(params.request.mediaPolicy, source)).map(source =>
      ({ source, origin: "creator" as const, effect: "deny" as const, evidence: "Host exclusion" }))],
  });
  const requestedPolicy = restrictCreationMediaPolicy(incomingPolicy);
  const boundPolicy = params.request.mode === "plan" ? requestedPolicy
    : restrictCreationMediaPolicy(mediaExecutor.bindPolicy(params.project.projectId, requestedPolicy));
  const routing = params.request.stageRouting ?? params.stageRouting;
  // Tentative language no longer creates an allow rule. Defer the affected operations
  // for this turn, including when a previous host supplied an ambiguous grant.
  const intent = parseCreationConstraints("prompt" in command ? command.prompt : "");
  const narrowed = (source: "model3d" | "downloads") => {
    if (requestedPolicy.rules.some(rule => rule.source === source && rule.effect === "allow")) return false;
    const decision = source === "model3d" ? intent.externalModels : intent.downloads;
    return incomingPolicy.rules.some(rule => rule.source === source && rule.effect === "allow") ||
      decision.evidence.some(item => item.state === "undecided" || item.state === "preferred");
  };
  // Apply a turn-local restriction. A later explicit approval can grant access.
  const mediaPolicy = narrowed("downloads") ? creationMediaPolicy("", { prior: boundPolicy, approvedRules: [
    { source: "downloads", effect: "deny", origin: "creator", evidence: "Download authorization unclear" },
  ] }) : boundPolicy;
  const staleGrant = routing?.mediaScope && routing.mediaScope.policyDigest !== mediaPermissionDigest(mediaPolicy);
  // Retiring an ambiguous grant must not fall back to unscoped paid generation.
  const blocked = blockedMediaKinds(mediaPolicy, narrowed("model3d") || staleGrant ? ["model3d"] : []);
  params = { ...params, request: { ...params.request, mediaPolicy, blockedMediaKinds: blocked } };
  const lease = routing?.authorLease;
  if (lease && (lease.projectId !== params.project.projectId || lease.sessionId !== routing.projectSessionId ||
      lease.attemptId !== params.request.attemptId || lease.baseRevision !== params.request.baseRevision ||
      lease.casVersion !== command.expectedCasVersion || lease.workerEpoch !== command.workerEpoch ||
      !Number.isSafeInteger(lease.generation) || lease.generation < 1)) throw new Error("Stale creation writer");
  if (routing?.continuation && !lease) throw new Error("Continuation requires a current creation writer");
  const refinement = params.request.stageRouting?.isolatedRefinement === true;
  if (!refinement && params.stageRouting?.isolatedRefinement && params.request.repairFeedback) {
    throw new Error("Mismatched private repair routing");
  }
  if (refinement && (stageRouting?.stage !== "targeted-refinement" || params.request.stageRouting?.stage !== stageRouting.stage ||
      params.request.mode !== "execute" || params.workspaceDir !== params.request.workspaceDir ||
      !params.request.baseSourceRev || !playSession || !playtestCandidate)) {
    throw new Error("Invalid private refinement workspace or missing verification callbacks");
  }
  const slot = refinement ? host.repairSlot : undefined;
  // Claim before any await. At most the immediately preceding draft can be
  // resumed, and a rejected, cancelled or mismatched request consumes it.
  const pending = slot?.pending;
  if (slot) delete slot.pending;
  const snapshotHash = (snapshot: CodingRunResult["snapshot"]) => {
    const { creationStage: _stage, ...saved } = snapshot;
    return hashBinding(saved);
  };
  // Paths can be reused after cleanup. Check both private directories
  // without tying the draft to the lifetime of a pooled CLI process.
  const draftOwner = async () => {
    const tmp = params.request.privateTmpDir;
    if (!tmp) return;
    const stats = await Promise.all([params.request.workspaceDir, tmp].map(dir => lstat(dir, { bigint: true })))
      .catch(() => undefined);
    if (!stats?.every(st => st.isDirectory())) return;
    return hashBinding(stats.map(st => [String(st.dev), String(st.ino), String(st.birthtimeNs)]));
  };
  const draftDigest = () => new LocalCasStore(params.request.workspaceDir)
    .computeSourceDigest(params.request.workspaceDir, signal).catch(() => undefined);
  const repairing = refinement && Boolean(params.request.repairFeedback);
  if (repairing && slot) signal = AbortSignal.any([signal, slot.authority.signal]);
  // A digest mismatch invalidates the whole request, including the old
  // prompt and images. It can never select a fresh thread or another route.
  let invalidDraft = false;
  const verifyDraft = async () => {
    const feedback = params.request.repairFeedback;
    if (invalidDraft || !pending || !feedback || signal.aborted || command.kind !== "edit" || !routing?.projectSessionId ||
        !routing.jobId || !matchesRepairSeal(feedback, pending.sourceDigest) ||
        await draftOwner() !== pending.owner || await draftDigest() !== pending.sourceDigest ||
        await draftOwner() !== pending.owner || signal.aborted) {
      invalidDraft = true;
      throw new Error("Private repair no longer owns the verified draft");
    }
  };
  if (repairing) await verifyDraft();
  const assertWorkspace = (requested?: string) => {
    if (refinement && (signal.aborted || (requested !== undefined && requested !== params.workspaceDir))) {
      throw new Error("Unauthorized refinement workspace");
    }
  };
  const stageStartedAt = Date.now();
  const projectKey = codexProjectPoolKey(params.project.projectId, params.workspaceDir ?? params.request.workspaceDir);
  const token = params.turnToken;
  const pinned = token ? host.pinnedTurnSettings.get(token) : undefined;
  const settings = pinned?.projectKey === projectKey ? pinned.settings : await host.getSettings();
  const toolSurface = pinned?.projectKey === projectKey ? pinned.toolSurface :
    params.toolSurface ?? resolveDesktopToolSurface(process.env);
  if (token && pinned?.projectKey !== projectKey) {
    host.pinnedTurnSettings.set(token, { projectKey, settings, toolSurface });
  }

  const allSecrets = await host.collectAllStoredSecrets();
  let byokEffective: ResolvedDesktopLlmEndpoint | null = null;
  let byokApiKey = "";
  if (!stageRouting && settings.activeEngine === "pi-byok") {
    const active = await chatEndpoint(settings, host);
    byokEffective = active.endpoint;
    byokApiKey = active.key;
    if (byokApiKey && !allSecrets.includes(byokApiKey)) allSecrets.push(byokApiKey);
  }

  const streamRedactor = new StreamingSecretRedactor(allSecrets);
  let lastDeltaAttemptId = params.request.attemptId;
  const flushStreamRedactor = () => {
    const tail = streamRedactor.flush();
    if (tail) {
      onEvent({
        type: "assistant_delta",
        attemptId: lastDeltaAttemptId,
        timestamp: new Date().toISOString(),
        text: tail,
      });
    }
  };
  const emittedAudioNoticeKeys = new Set<string>();
  const audioIntents: AgentAudioIntents = {};
  if (token) {
    for (const notice of mediaExecutor.getAudioIntentNotices(params.project.projectId)) {
      if (notice.sessionId === token && notice.actualSource === "external") {
        audioIntents[notice.capability] = { providerId: notice.requestedProvider, providerName: notice.badgeLabel };
      }
    }
  }
  const projectAudioOutcomeToTurn = (
    outcome: Awaited<ReturnType<DesktopMediaExecutor["generateAudioWithSettings"]>>,
  ) => {
    if (!outcome.provenance || outcome.provenance.projectId !== params.project.projectId) return;
    const notice = projectAudioIntentNotice({
      receipt: outcome.provenance,
      ...(outcome.canOfferBuiltinPreview !== undefined
        ? { canOfferBuiltinPreview: outcome.canOfferBuiltinPreview }
        : {}),
      secrets: allSecrets,
    });
    const key = JSON.stringify([notice.dedupeKey, notice.state]);
    if (emittedAudioNoticeKeys.has(key)) return;
    emittedAudioNoticeKeys.add(key);
    onEvent(projectAudioNoticeToRuntimeEvent(notice, params.request.attemptId, allSecrets));
  };

  const grant = routing?.mediaScope;
  const scope = staleGrant ? undefined : grant;
  const projectId = params.project.projectId;
  if (grant && (!stageRouting || grant.creationJobId !== routing?.jobId ||
      grant.revision !== params.request.baseRevision || grant.casVersion !== params.request.command.expectedCasVersion)) {
    throw new Error("Invalid stage media authority");
  }
  const currentModels = new Set<string>();
  const paid = new Map<string, PaidModelSlot>();
  if (stageRouting?.paidModelSlots) {
    if (!scope) throw new Error("Missing creation media authority");
    const slots = new Set<string>();
    for (const binding of stageRouting.paidModelSlots) {
      const grant = Object.freeze({ ...binding.authorization });
      if (grant.projectId !== projectId || grant.kind !== "model3d" || grant.creationJobId !== scope.creationJobId ||
          grant.policyDigest !== scope.policyDigest || slots.has(grant.slot) ||
          mediaDecision(mediaPolicy, "model3d", { provider: grant.providerId, slot: grant.slot }) !== "allow") {
        throw new Error("Invalid paid model authority");
      }
      slots.add(grant.slot);
      paid.set(stageModelPlan(scope, grant.slot, grant).operationId, { ...binding, authorization: grant });
    }
  }
  const lookup = (operationId?: string) => {
    if (!scope || signal.aborted || blocked.includes("model3d")) return null;
    const journal = host.getOrOpenMediaJobJournal();
    if (!stageRouting?.paidModelSlots) return permittedStageModel(journal, projectId, mediaPolicy, scope);
    for (const [id, binding] of paid) {
      if ((operationId && operationId !== id) || !binding.current()) continue;
      const record = permittedStageModel(journal, projectId, mediaPolicy, scope, id);
      if (record) {
        journal.assertPaidAuthorization(record.job.jobId, binding.authorization);
        return record;
      }
    }
    return null;
  };
  const handoff = () => {
    const grant = lookup();
    return grant ? { modelHandoff: { operationId: grant.job.idempotencyKey, status: grant.job.status,
      outputPath: grant.target, required: grant.required } } : {};
  };
  const timer = new CreationTimer();
  let continuity: Continuity = params.initialSnapshot && stageRouting ? "missing_identity" : "fresh";
  const activeTools = new Set<string>();
  let toolsStarted = 0;
  let stepCount = 0;
  let awaitingImage = false;
  let providerStarted = 0;
  const imageReturned = (images?: readonly string[]) => {
    if (!images?.length) return;
    timer.mark("imageSent");
    awaitingImage = true;
  };
  const snapshots = new Map<string, string>();
  const observedStageEvidenceTools: string[] = [];
  const attemptFailures: string[] = [];
  const runId = randomUUID();
  const withAttemptDiagnostics = (receipt: StageExecutionReceipt) => StageExecutionReceiptSchema.parse({
    ...handoff(),
    ...receipt, attemptId: params.request.attemptId, runId, timing: timer.summary, continuity,
    stepCount: Math.max(stepCount, observedStageEvidenceTools.length + attemptFailures.length),
    ...(observedStageEvidenceTools.length ? { attemptActions: observedStageEvidenceTools.slice(-128) } : {}),
    ...(attemptFailures.length ? { attemptFailures: attemptFailures.slice(-128) } : {}),
  });
  let resolvedStageTarget: ResolvedDesktopStageSessionTarget | null = null;
  let stageReceiptEmitted = false;
  const emitStageReceiptOnce = (receipt: StageExecutionReceipt) => {
    if (!stageRouting || stageReceiptEmitted) return;
    stageReceiptEmitted = true;
    stageRouting.onStageReceipt?.(receipt);
  };

  const safeOnEvent = (ev: RuntimeEvent) => {
    if (ev.type === "tool_finished" && ev.callId.startsWith("audio-notice:")) return;
    if (awaitingImage && (ev.type === "assistant_delta" || ev.type === "thinking_pulse" || ev.type === "tool_started")) {
      timer.mark("providerReceipt");
      awaitingImage = false;
    }
    if (ev.type === "tool_started") {
      if (!activeTools.has(ev.callId)) ++stepCount;
      if (!activeTools.size) toolsStarted = Date.now();
      activeTools.add(ev.callId);
    } else if (ev.type === "tool_finished" && activeTools.delete(ev.callId) && !activeTools.size) {
      timer.summary.toolRoundTripMs += Math.max(0, Date.now() - toolsStarted);
    }
    if (ev.type === "assistant_delta") {
      lastDeltaAttemptId = ev.attemptId;
      const safeText = streamRedactor.push(ev.text);
      if (safeText) {
        onEvent({ ...ev, text: safeText });
      }
      return;
    }
    let nextEvent = redactRuntimeEvent(ev, allSecrets);
    if (nextEvent.type === "tool_started" && nextEvent.target && isAudioTool(nextEvent.toolName)) {
      nextEvent = { ...nextEvent, target: redactAudioDiagnostics(nextEvent.target, allSecrets) };
    }
    if (nextEvent.type === "tool_finished" && isAudioTool(nextEvent.toolName)) {
      nextEvent = {
        ...nextEvent,
        ...(nextEvent.summary ? { summary: redactAudioDiagnostics(nextEvent.summary, allSecrets).slice(0, 240) } : {}),
        ...(nextEvent.errorMessage ? { errorMessage: redactAudioDiagnostics(nextEvent.errorMessage, allSecrets).slice(0, 240) } : {}),
      };
    }
    // Tool events can occur between two fragments of the same assistant credential.
    onEvent(nextEvent);
  };

  try {
    let configuredProviders: string[] = [];
    let unreadableSecretProviders: string[] = [];
    let credentialsUnreadable = false;
    try {
      configuredProviders = await host.listAiCredentialIds();
      unreadableSecretProviders = await host.listUnreadableAiCredentialIds?.().catch(() => []) ?? [];
    } catch {
      credentialsUnreadable = true;
      configuredProviders = [];
    }
    const mediaCaps = resolveMediaCapabilitiesStatus({
      settings,
      configuredProviders,
      unreadableSecretProviders,
      credentialsUnreadable,
    });

    // Optional per-stage provider routing (100% opt-in; default single-provider flow untouched when omitted)
    if (stageRouting) {
      const mergedStageAssignments =
        stageRouting.stageAssignment || stageRouting.stageAssignments
          ? {
              ...(stageRouting.stageAssignments ?? {}),
              ...(stageRouting.stageAssignment
                ? { [stageRouting.stage]: stageRouting.stageAssignment }
                : {}),
            }
          : undefined;
      // An inferred stage must not change the creator's selected account or billing route.
      const pinnedJob = params.request.stageRouting?.jobId;
      const activeId = pinnedJob ? collectConfiguredDesktopStageCandidates({
        settings, configuredProviders, byokModelsCache: host.byokModelsCache, credentialsUnreadable,
      }).find(candidate => candidate.isActiveDefault)?.providerId : undefined;
      const stageResolution = await resolveDesktopStageSessionTarget({
        host,
        settings,
        stage: stageRouting.stage,
        configuredProviders,
        credentialsUnreadable,
        ...(mergedStageAssignments ? { stageAssignments: mergedStageAssignments } : {}),
        ...(stageRouting.preferredProviderId || activeId ? { preferredProviderId: (stageRouting.preferredProviderId ?? activeId)! } : {}),
        ...(stageRouting.preferredModelId ? { preferredModelId: stageRouting.preferredModelId } : {}),
      });
      const explicit = mergedStageAssignments?.[stageRouting.stage];
      if (pinnedJob && stageResolution.ok &&
          ![explicit?.providerId, explicit?.fallbackProviderId, activeId, stageRouting.preferredProviderId]
            .includes(stageResolution.target.providerId)) {
        throw new Error("No authorized provider for the current creation stage");
      }
      if (!stageResolution.ok) {
        emitStageReceiptOnce(stageResolution.receipt);
        flushStreamRedactor();
        const fallbackSnapshot =
          MockSessionSnapshotSchema.parse({
            formatVersion: 1,
            adapterKind: "mock",
            provider: stageResolution.receipt.assignedProviderId,
            modelId: stageResolution.receipt.assignedModelId,
            headerJson: "{}",
            entriesJson: "[]",
            activeLeafId: null,
            savedAt: new Date().toISOString(),
          });
        return {
          attemptId: params.request.attemptId,
          disposition: "failed",
          settled: false,
          cancelled: false,
          finalText: "",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: stageResolution.receipt.assignedProviderId,
          modelId: stageResolution.receipt.assignedModelId,
          snapshot: redactSessionSnapshot(fallbackSnapshot, allSecrets),
          errorMessage: redactSecrets(stageResolution.unmetNote, allSecrets),
          stageReceipt: stageResolution.receipt,
        };
      }
      resolvedStageTarget = stageResolution.target;
      if (refinement && params.request.repairFeedback && explicit &&
          (explicit.providerId !== resolvedStageTarget.providerId || explicit.modelId !== resolvedStageTarget.modelId)) {
        throw new Error("Original refinement provider or model unavailable for repair");
      }
      if (resolvedStageTarget.engine === "pi-byok") {
        byokEffective = resolvedStageTarget.byokEndpoint ?? null;
        byokApiKey = resolvedStageTarget.byokApiKey ?? "";
        if (byokApiKey && !allSecrets.includes(byokApiKey)) {
          allSecrets.push(byokApiKey);
        }
      }
    }
    const sfxIntent = resolveAudioIntentPolicy({
      capability: "sfx",
      ...(audioIntents.sfx ? { earlierExternalIntent: audioIntents.sfx } : {}),
      settings,
      capabilities: mediaCaps,
      credentialsUnreadable,
      caller: "agent",
      scope: { projectId: params.project.projectId, ...(token ? { sessionId: token } : {}) },
    });
    const musicIntent = resolveAudioIntentPolicy({
      capability: "music",
      ...(audioIntents.music ? { earlierExternalIntent: audioIntents.music } : {}),
      settings,
      capabilities: mediaCaps,
      credentialsUnreadable,
      caller: "agent",
      scope: { projectId: params.project.projectId, ...(token ? { sessionId: token } : {}) },
    });
    const toUnifiedAudioInfo = (decision: AudioIntentDecision): UnifiedAudioProviderInfo =>
      decision.allowed
        ? {
            providerId: decision.provider.id,
            providerName: decision.provider.displayName,
            protocol: decision.protocol,
            intentState: decision.source === "external" ? "usable" : "built-in",
          }
        : {
            providerId: decision.requestedProvider,
            providerName: decision.requestedProviderName,
            intentState: "unavailable",
            reasonCode: decision.reasonCode,
            userNotice: decision.userNotice,
          };
    // Keep retained provider intent visible even if credentials are missing.
    // An unavailable provider is diagnostic information, never a generation grant.
    const audioProviders = {
      ...(!blocked.includes("sfx") ? { sfx: toUnifiedAudioInfo(sfxIntent) } : {}),
      ...(!blocked.includes("music") ? { music: toUnifiedAudioInfo(musicIntent) } : {}),
    };
    const wireSfxCallback = audioProviders.sfx && mediaCaps.sfxAvailable && sfxIntent.allowed;
    const wireMusicCallback = audioProviders.music && mediaCaps.musicAvailable && musicIntent.allowed;

    const noticeScope = params.request.attemptId;
    // Opt in through the existing image tool, never by dispatching from the Host.
    const study = stageRouting?.stage === "bootstrap-playable" && routing?.jobId && params.request.baseRevision === 0 &&
      params.request.authorStudyAvailable && !params.request.repairFeedback && !params.request.userAttachments?.length && params.request.creatorMessage &&
      resolvedStageTarget?.assignment.capabilities.multimodalVision && mediaCaps.imageAvailable &&
      !blocked.includes("image") && routing.mediaBudgetAvailable === true &&
      routing.deepCreationBudget?.maxCostUsd === undefined && toolSurface === "unified" && playtestCandidate
      ? authorStudy(mediaPolicy, params.request.attemptId, params.request.creatorMessage) : undefined;
    const hostToolCallbacks: UnifiedHostToolCallbacks & {
      authorizeProceduralAudio: (kind: AudioCapability) => void;
      audioProviders: typeof audioProviders;
    } = {
      audioProviders,
      ...(stageRouting ? {
        produceStageAsset: stageRouting.produceStageAsset ?? (async () => {
          throw new Error("No active stage asset workspace lease");
        }),
        onStageAction: (action, ok) => {
          if (ok) observedStageEvidenceTools.push(action.slice(0, 160));
          else attemptFailures.push(action.slice(0, 160));
        },
      } : {}),
      authorizeProceduralAudio: (kind) => {
        const intent = audioIntents[kind] ?? summarizeIntendedExternalAudioProvider({
          capability: kind, settings, capabilities: mediaCaps, credentialsUnreadable,
        });
        assertProceduralAudioAuthorized({
          caller: "agent",
          capability: kind,
          intendedExternalProviders: intent ? {
            [kind]: {
              providerId: redactAudioDiagnostics(intent.providerId, allSecrets),
              providerName: redactAudioDiagnostics(intent.providerName, allSecrets),
            },
          } : {},
        });
      },
      toolSurface,
      libraryRoots: host.libraryRoots,
      ...(scope ? {
        stageModelScope: scope,
        ...(stageRouting?.paidModelSlots ? {
          stageModelIntent: (slot: string) => {
            const binding = [...paid.values()].find(b => b.authorization.slot === slot);
            if (!binding?.current()) throw new Error("Slot has no active paid authorization");
            return { projectId, intentVersion: binding.authorization.intentVersion };
          },
          validateModelIntake: (operationId: string, output: string, digest: string) => {
            const record = lookup(operationId);
            if (!record || record.target !== output || record.job.status !== "completed" || record.job.contentHash !== digest) {
              throw new Error("Paid model bytes or slot changed");
            }
          },
        } : {}),
        onModelIntake: (operationId: string, hash: string) => {
          signal.throwIfAborted();
          host.getOrOpenMediaJobJournal().recordStageIntake(projectId, scope, operationId, hash);
        },
        authorizeModelResume: (operationId: string, outputPath: string) => {
          const grant = lookup(operationId);
          if (!grant || grant.job.idempotencyKey !== operationId || grant.target !== outputPath) {
            throw new Error("Use the authorized operation and its original versioned destination");
          }
        },
      } : {}),
      mediaOperationScope: token ?? params.request.attemptId,
      ...(study ? { authorStudy: study } : {}),
      getMediaCollectionOptions: (kind, operationId) =>
        host.getOrOpenMediaJobJournal().getJobByOperationId(params.project.projectId, kind, operationId)?.collectionOptions ?? null,
      drainMediaReadyNotices: () =>
        host.backgroundMediaJobs.drainNotices({
          projectId: params.project.projectId,
        }).filter(notice => {
          if (isAuthorStudyPath(notice.outputPath)) return false;
          if (mediaBlocked(mediaPolicy, notice.kind, { provider: notice.provider, slot: notice.outputPath })) return false;
          if (notice.kind !== "model3d") return true;
          if (stageRouting) return scope ? lookup(notice.operationId)?.job.jobId === notice.jobId : currentModels.has(notice.operationId);
          return !host.getOrOpenMediaJobJournal().getJob(notice.jobId)?.collectionOptions?.stageModel;
        }),
      resumeMediaOperation: async (kind, operationId, resumeSignal, opts) => {
        if (kind === "sfx" || kind === "music") {
          mediaExecutor.assertAgentCanResumeAudioOperation(params.project.projectId, kind, operationId);
        }
        if (kind === "model3d" && stageRouting && !scope && !currentModels.has(operationId)) {
          throw new Error("Cross-stage model recovery requires explicit creator permission");
        }
        if (kind === "model3d" && scope && lookup(operationId)?.job.idempotencyKey !== operationId) {
          throw new Error("No matching stage model lease");
        }
        if (kind === "model3d" && scope && stageRouting?.paidModelSlots) {
          const binding = paid.get(operationId);
          if (!binding) throw new Error("Unauthorized operation");
          const journal = host.getOrOpenMediaJobJournal();
          const result = await dispatchPaidModel(journal, binding, scope,
            resumeSignal ? AbortSignal.any([signal, resumeSignal]) : signal);
          return { kind, operationId, collectionOptions: journal.stageModel(projectId, scope, operationId)!.job.collectionOptions ?? null, result };
        }
        return mediaExecutor.resumeMediaOperation(params.project.projectId, kind, operationId, resumeSignal ?? signal, {
          ...(scope ? { stageScope: scope } : {}),
          ...(opts?.waitBudgetMs !== undefined ? { waitBudgetMs: opts.waitBudgetMs } : {}),
          noticeScope,
          caller: "agent",
        });
      },
      ...(params.project.engineId === "godot-4" && host.godotToolsProvider
        ? { godot: host.godotToolsProvider(params.request.workspaceDir, signal) }
        : {}),
      ...(stageRouting ? {
        blenderExecutor: {
          probeCapabilities: async opts => {
            if (!stageRouting.probeStageBlender) throw new Error("No active stage Blender lease");
            return stageRouting.probeStageBlender(opts?.signal);
          },
          runAssetJob: async () => { throw new Error("Stage Blender production requires the active Worker lease"); },
        },
      } : host.blenderExecutor ? { blenderExecutor: host.blenderExecutor } : {}),
      ...(playtestCandidate ? { playtestCandidate: async opts => {
        assertWorkspace(opts?.candidateWorkspaceDir);
        const result = await playtestCandidate(refinement ? { ...opts, candidateWorkspaceDir: params.request.workspaceDir } : opts);
        signal.throwIfAborted();
        if (result.screenshotDataUrls?.length) timer.mark("firstBrowserFrame");
        if (result.reviewContext?.observedActions.some(a => a.passed)) {
          timer.mark("inputDelivered");
          timer.mark("stateChanged");
        }
        imageReturned(result.screenshotDataUrls);
        return result;
      } } : {}),
      ...(playSession ? { playSession: async args => {
        assertWorkspace(args.candidateWorkspaceDir);
        const result = await playSession(refinement ? { ...args, candidateWorkspaceDir: params.request.workspaceDir } : args);
        signal.throwIfAborted();
        const id = result.sessionId ?? args.sessionId;
        if (result.ok && args.action === "open" && (snapshots.size || routing?.continuation)) timer.mark("reopen");
        if (result.screenshotDataUrls?.length) timer.mark("firstBrowserFrame");
        const realInput = args.action === "act" &&
          result.actionResults?.some(step => step.ok && ["key", "click", "drag", "chord"].includes(step.type));
        if (realInput) timer.mark("inputDelivered");
        if (id && result.snapshot) {
          const digest = hashBinding(result.snapshot);
          if (realInput && snapshots.has(id) && snapshots.get(id) !== digest) timer.mark("stateChanged");
          snapshots.set(id, digest);
        }
        imageReturned(result.screenshotDataUrls);
        return result;
      } } : {}),
      ...(!blocked.includes("image") && mediaCaps.imageAvailable
        ? {
            generateImage: (args) =>
              mediaExecutor.generateImageOperationWithSettings(
                settings,
                {
                  projectId: params.project.projectId,
                  caller: "agent",
                  ...(args.operationId ? { idempotencyKey: args.operationId } : {}),
                  prompt: args.prompt,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.modelId ? { modelId: args.modelId } : {}),
                  ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
                  ...(args.transparentBackground !== undefined
                    ? { transparentBackground: args.transparentBackground }
                    : {}),
                  ...(args.referenceImages ? { referenceImages: args.referenceImages } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              ),
          }
        : {}),
      ...(mediaCaps.speechAvailable
        ? {
            generateTts: (args) =>
              mediaExecutor.generateTtsOperationWithSettings(
                settings,
                {
                  projectId: params.project.projectId,
                  caller: "agent",
                  ...(args.operationId ? { idempotencyKey: args.operationId } : {}),
                  text: args.text,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.voice ? { voice: args.voice } : {}),
                  ...(args.stylePrompt ? { stylePrompt: args.stylePrompt } : {}),
                  ...(args.model ? { model: args.model } : {}),
                  ...(args.speakers ? { speakers: args.speakers } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              ),
          }
        : {}),
      ...(wireSfxCallback
        ? {
            generateSfx: async (args) => {
              const outcome = await mediaExecutor.generateAudioWithSettings(
                "sfx",
                settings,
                {
                  projectId: params.project.projectId,
                  prompt: args.prompt,
                  idempotencyKey: args.operationId,
                  caller: "agent",
                  agentAudioIntents: audioIntents,
                  ...(token ? { sessionId: token } : {}),
                  attemptId: params.request.attemptId,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.model ? { model: args.model } : {}),
                  ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
                  ...(args.promptInfluence !== undefined ? { promptInfluence: args.promptInfluence } : {}),
                  ...(args.loop !== undefined ? { loop: args.loop } : {}),
                  ...(args.preset ? { preset: args.preset } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              );
              projectAudioOutcomeToTurn(outcome);
              return outcome;
            },
          }
        : {}),
      ...(wireMusicCallback
        ? {
            generateMusic: async (args) => {
              const outcome = await mediaExecutor.generateAudioWithSettings(
                "music",
                settings,
                {
                  projectId: params.project.projectId,
                  prompt: args.prompt,
                  idempotencyKey: args.operationId,
                  caller: "agent",
                  agentAudioIntents: audioIntents,
                  ...(token ? { sessionId: token } : {}),
                  attemptId: params.request.attemptId,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.model ? { model: args.model } : {}),
                  ...(args.durationSec !== undefined ? { durationSec: args.durationSec } : {}),
                  ...(args.instrumental !== undefined ? { instrumental: args.instrumental } : {}),
                  ...(args.loop !== undefined ? { loop: args.loop } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              );
              projectAudioOutcomeToTurn(outcome);
              return outcome;
            },
          }
        : {}),
      ...(!blocked.includes("model3d") && routing?.mediaBudgetAvailable !== false && (paid.size > 0 || mediaCaps.model3dAvailable)
        ? {
            generateModel3d: (args) => {
              signal.throwIfAborted();
              if (scope && stageRouting?.paidModelSlots) {
                const binding = paid.get(args.operationId);
                if (!binding) throw new Error("Unauthorized slot");
                return dispatchPaidModel(host.getOrOpenMediaJobJournal(), binding, scope,
                  args.signal ? AbortSignal.any([args.signal, signal]) : signal, args);
              }
              currentModels.add(args.operationId);
              return mediaExecutor.generateModel3dWithSettings(
                settings,
                {
                  projectId: params.project.projectId,
                  caller: "agent",
                  prompt: args.prompt,
                  idempotencyKey: args.operationId,
                  ...(args.providerId ? { providerId: args.providerId } : {}),
                  ...(args.modelId ? { modelId: args.modelId } : {}),
                  ...(args.mode ? { mode: args.mode } : {}),
                  ...(args.referenceImage ? { referenceImage: args.referenceImage } : {}),
                  ...(args.skipReferenceImage !== undefined ? { skipReferenceImage: args.skipReferenceImage } : {}),
                  ...(args.artDirection !== undefined ? { artDirection: args.artDirection } : {}),
                  ...(args.targetPolycount !== undefined ? { targetPolycount: args.targetPolycount } : {}),
                  ...(args.assetProfile !== undefined ? { assetProfile: args.assetProfile } : {}),
                  ...(args.posePreset !== undefined ? { posePreset: args.posePreset } : {}),
                  ...(args.texture !== undefined ? { texture: args.texture } : {}),
                  ...(args.pbr !== undefined ? { pbr: args.pbr } : {}),
                  ...(args.rig !== undefined ? { rig: args.rig } : {}),
                  ...(args.animationPreset !== undefined ? { animationPreset: args.animationPreset } : {}),
                  ...(args.animationPresets !== undefined ? { animationPresets: args.animationPresets } : {}),
                  ...(args.animationActions !== undefined ? { animationActions: args.animationActions } : {}),
                  ...(args.animationPrompts !== undefined ? { animationPrompts: args.animationPrompts } : {}),
                  ...(args.animationInPlace !== undefined ? { animationInPlace: args.animationInPlace } : {}),
                  ...(args.collectionOptions ? { collectionOptions: args.collectionOptions } : {}),
                },
                args.signal ?? signal,
                {
                  ...(args.waitBudgetMs !== undefined ? { waitBudgetMs: args.waitBudgetMs } : {}),
                  noticeScope,
                },
              );
            },
          }
        : {}),
    };

    const turnMode = params.request.mode ?? "execute";
    const isExecuteMode = turnMode === "execute";
    const effectiveHostToolCallbacks = turnMode === "text" ? undefined : hostToolCallbacks;
    const unifiedToolGuidance =
      toolSurface === "unified" && turnMode !== "text"
        ? formatUnifiedToolGuidance({
            mode: turnMode,
            mediaPolicy,
            bootstrapDepth: stageRouting?.stage === "bootstrap-playable" ? params.request.stageRouting?.depthMode : undefined,
            refinement: Boolean(stageRouting && stageRouting.stage !== "bootstrap-playable"),
            blockedMediaKinds: params.request.blockedMediaKinds,
            engineId: params.project.engineId,
            toolSurface,
            audioProviders,
            callbacks: effectiveHostToolCallbacks,
          })
        : "";
    let pendingMediaContext = "";
    if (isExecuteMode && !stageRouting) {
      pendingMediaContext = redactAudioDiagnostics(mediaExecutor.formatCrossTurnMediaReceipts(projectId, toolSurface), allSecrets);
    } else if (isExecuteMode && scope && !blocked.includes("model3d")) {
      const grant = lookup();
      if (grant) {
        const operationId = grant.job.idempotencyKey;
        const outputPath = grant.target;
        let collection = "uncollected";
        if (refinement && !repairing && grant.job.status !== "failed" &&
            (grant.job.status !== "unknown_outcome" || grant.job.providerJobId)) {
          // One non-blocking observation in the current private candidate. No asynchronous workspace writer.
          const checked = await executeUnifiedHostTool({
            mode: "execute", workspaceDir: params.request.workspaceDir, ops: createRestrictedWorkspaceOps(params.request.workspaceDir),
            toolSurface, mediaPolicy, blockedMediaKinds: blocked, signal, callbacks: hostToolCallbacks,
          }, toolSurface === "legacy" ? "pressmake_resume_media_operation" : "pressmake_asset", {
            ...(toolSurface === "legacy" ? {} : { action: "resume_media" }), kind: "model3d", operationId, outputPath, waitSeconds: 0,
          });
          signal.throwIfAborted();
          collection = String(checked.details?.outcome ?? "intake_failed");
        }
        const current = lookup();
        if (current) pendingMediaContext = [
          "[Host stage model] " + JSON.stringify({ operationId, outputPath, provider: current.job.providerId,
            status: current.job.status, collection, sha256: current.intakeHash, required: current.required,
            profile: current.job.collectionOptions?.assetProfile, maxTriangles: current.job.collectionOptions?.maxGameTriangles }),
          "Never resubmit. Collect only via resume_media with kind=model3d and the given operationId/outputPath. Keep the local fallback.",
          "Use loadConfiguredGlb(createConfiguredGltfLoader(), outputPath, signal, sha256) from @pressmake/three-runtime. Verify scale, pivot, collisions, motion and visibility in both action views.",
        ].join("\n").slice(0, 1200);
      } else {
        pendingMediaContext = "Stay within the authorized media grant. Use the versioned outputPath in the host receipt and retain a local fallback.";
      }
    }
    const globalInstructions = settings.customInstructions;
    const stageContext = stageRouting?.boundedContextPrompt ?? routing?.boundedContextPrompt ?? "";
    const stageRules = stageRouting?.stage === "bootstrap-playable"
      ? bootstrapRules(stageContext)
      : [{ source: "director" as const, id: "stage.context", text: stageContext }];
    const check = playableCheckRule(toolSurface);
    const systemPrefix = stageRouting?.stage === "bootstrap-playable" &&
      params.request.userPrompt.startsWith(bootstrapPlayableHeader(params.project.engineId) + "\n" + check.text + "\n")
      ? params.request.systemPrompt.replace("\n" + check.text, "") : params.request.systemPrompt;
    const guidance = renderCreationRules([
      ...stageRules,
      { source: "tools", id: "tools.availability", text: unifiedToolGuidance },
      { source: "desktop", id: "audio.legacy", text: isExecuteMode && toolSurface === "legacy"
        ? "外部音频不可用或任务未完成时，保留原任务并报告状态。内置试听须由用户在音频工坊明确操作。" : "" },
    ], systemPrefix);
    const effectiveSystemPrompt = [
      guidance.text, pendingMediaContext,
      study && isExecuteMode
        ? 'Only if composition is critical and generation is authorized, use pressmake_asset generate_image once with outputPath "' +
          study.outputPath + '", waitSeconds 0 and prompt describing the key action from the ' + study.viewport +
          ' gameplay camera. Optional study only. Continue building immediately. playtest_candidate collects it when ready.'
        : "",
      globalInstructions?.trim() ? `[Global Creator Custom Instructions]\n${globalInstructions}` : "",
    ].filter(Boolean).join("\n\n");
    const { mediaScope: _mediaScope, ...stageDetails } = params.request.stageRouting ?? {};
    const effectiveRequest = {
      ...params.request,
      // Direct staged calls may supply routing separately from the serialized worker request.
      ...(stageRouting ? { stageRouting: { ...stageDetails, ...(scope ? { mediaScope: scope } : {}), stage: stageRouting.stage } } : {}),
      systemPrompt: effectiveSystemPrompt,
      signal,
    };

    providerStarted = Date.now();
    timer.summary.queueMs = Math.max(0, providerStarted - stageStartedAt);
    // CLI subscriptions do not provide an enforceable per-call USD quote.
    // A later copy of routing must not be able to erase an earlier limit.
    const assistanceBudgetAvailable = !slot?.budgetLimited && routing?.mediaBudgetAvailable === true &&
      [routing, params.stageRouting, stageRouting].every(r => r?.deepCreationBudget?.maxCostUsd === undefined &&
        r?.deepCreationBudget?.maxRefinementRounds !== 0) && params.stageRouting?.mediaBudgetAvailable !== false;
    const bindSession = (provider: string, model: string): SessionBinding => ({
      revision: params.request.baseRevision ?? 0,
      identity: hashBinding([projectId, routing?.projectSessionId, routing?.jobId, token, lease,
        params.request.baseSourceRev, provider, model, ...(refinement ? [params.project.engineId,
          params.request.nextRevision, command.expectedRevision, command.expectedCasVersion, command.workerEpoch,
          params.request.resumeFromCandidateSourceRev, settings.codex.reasoningEffort, settings.codex.serviceTier] : [])]),
      workspace: hashBinding([params.request.workspaceDir, params.request.privateTmpDir]),
      isolation: hashBinding([CODEX_MEMORY_ISOLATION_VERSION, settings.codex.projectPermissions[projectId],
        settings.codex.binaryPath, settings.codex.webSearchMode, settings.codex.imageGenerationEnabled,
        settings.acp, refinement, mediaPermissionDigest(mediaPolicy), ...(refinement ? [blocked, routing?.mediaScope,
          routing?.mediaBudgetAvailable, settings.customInstructions, toolSurface, audioProviders] : [])]),
      tools: hashBinding(buildCodexDynamicToolSpecs({ mode: turnMode, toolSurface,
        engineId: params.project.engineId, callbacks: effectiveHostToolCallbacks, mediaPolicy, blockedMediaKinds: blocked })),
    });
    // Ordinary edits may use their own snapshots. No staged history is
    // portable across providers, critics, jobs or unverified CLI accounts.
    const continuation = (provider: string, model?: string) => {
      const snapshot = params.initialSnapshot;
      if (!snapshot) return {};
      if (snapshot.provider !== provider || (model && snapshot.modelId !== model)) {
        continuity = "provider_changed";
        return {};
      }
      if (stageRouting || snapshot.creationStage) return {};
      return { initialSnapshot: snapshot };
    };
    const restoreRepair = () => {
      if (!repairing) return {};
      const snapshot = params.initialSnapshot;
      if (!slot || slot.authority.signal.aborted || !pending?.context ||
          snapshot?.creationStage !== "targeted-refinement" || snapshot.adapterKind !== "codex-cli" ||
          !snapshot.cliSessionId || snapshot.restoreCapability !== "full" ||
          snapshotHash(snapshot) !== pending.snapshotHash) throw new Error("Invalid private repair snapshot");
      const { revision, memoryIsolationVersion, toolSignature, lastTurnId } = JSON.parse(snapshot.payloadJson);
      if (revision !== params.request.nextRevision || !lastTurnId ||
          memoryIsolationVersion !== CODEX_MEMORY_ISOLATION_VERSION || !/^[a-f0-9]{64}$/.test(toolSignature)) {
        throw new Error("Invalid private repair snapshot");
      }
      const payloadJson = JSON.stringify({ revision, memoryIsolationVersion, toolSignature, lastTurnId, transcript: [] });
      const consent = settings.codex.projectPermissions[projectId]?.repairAssistance;
      const permitted = Object.hasOwn(settings.codex.projectPermissions, projectId) &&
        consent === "allow-billable-read-only" && !slot?.authority.signal.aborted &&
        pending.assistanceBudgetAvailable && assistanceBudgetAvailable;
      return { initialSnapshot: { ...snapshot, payloadJson }, privateRepair: { ...pending.context, verifyDraft, lifetime: slot.authority.signal },
        ...(slot && permitted ? { assistanceGrant: slot.authority.signal } : {}) };
    };
    let result: CodingRunResult;
    const effectiveEngine: AiEngineMode = resolvedStageTarget?.engine ?? settings.activeEngine;
    const stageModelOverride =
      resolvedStageTarget && resolvedStageTarget.modelId !== "default"
        ? resolvedStageTarget.modelId
        : undefined;
    const binding = bindSession(resolvedStageTarget?.providerId ?? effectiveEngine,
      stageModelOverride ?? (effectiveEngine === "codex-cli" ? settings.codex.modelId : undefined) ?? "default");
    if (repairing) {
      continuity = checkSessionBinding(pending?.binding, binding);
      if (continuity !== "continued") throw new Error("Private repair binding changed");
      if (effectiveEngine !== "codex-cli") await verifyDraft();
    }
    let repairContext: NonNullable<typeof pending>["context"];
    if (effectiveEngine === "codex-cli") {
      if (!settings.codex.enabled) {
        throw new Error("本机 Codex CLI 尚未启用，请在「设置 → 对话大脑」中先开启连接。");
      }
      const sandboxBaseDir = path.join(app.getPath("userData"), "codex-work");
      const allPermissions = settings.codex.projectPermissions;
      const permissions = CodexProjectPermissionsSchema.parse(
        isExecuteMode && Object.hasOwn(allPermissions, params.project.projectId)
          ? allPermissions[params.project.projectId]
          : {},
      );
      const attemptKey = JSON.stringify([projectKey, params.request.attemptId,
        stageRouting?.stage, resolvedStageTarget?.providerId, stageModelOverride ?? settings.codex.modelId]);
      const previousAttempt = host.codexAttempts.get(attemptKey);
      const canContinue = !refinement && Boolean(params.request.repairFeedback || routing?.continuation);
      if (canContinue) {
        continuity = checkSessionBinding(previousAttempt?.session && sessionBindings.get(previousAttempt.session), binding);
      }
      const session = canContinue && continuity === "continued" && previousAttempt?.turnToken === token
        ? previousAttempt?.session : undefined;
      const effectiveCodexModel = stageModelOverride ?? settings.codex.modelId;
      const activeSession = session ?? new CodexCodingSession({
        ...(settings.codex.binaryPath ? { binaryPath: settings.codex.binaryPath } : {}),
        ...(effectiveCodexModel ? { modelId: effectiveCodexModel } : {}),
        ...(settings.codex.reasoningEffort ? { reasoningEffort: settings.codex.reasoningEffort } : {}),
        ...(settings.codex.serviceTier ? { serviceTier: settings.codex.serviceTier } : {}),
        imageGenerationEnabled: settings.codex.imageGenerationEnabled,
        webSearchMode: settings.codex.webSearchMode,
        shellNetworkMode: refinement ? "disabled" : permissions.shellNetworkMode,
        allowedMcpServers: refinement ? [] : permissions.allowedMcpServers,
        serverPool: host.codexPool,
        projectKey: params.project.projectId,
        engineId: params.project.engineId,
        toolSurface,
        sandboxBaseDir,
        ...(params.workspaceDir ? { projectDir: params.workspaceDir } : {}),
        ...(refinement ? restoreRepair() : continuation("codex-cli", effectiveCodexModel)),
      });
      if (isExecuteMode && !refinement) {
        host.codexAttempts.delete(attemptKey);
        host.codexAttempts.set(attemptKey, { session: activeSession, ...(token ? { turnToken: token } : {}) });
        if (host.codexAttempts.size > 32) {
          const oldest = host.codexAttempts.keys().next().value;
          if (oldest) host.codexAttempts.delete(oldest);
        }
      }
      const privateContinuation = session && routing?.continuation && params.request.nextRevision !== undefined;
      // The provider stores the produced revision. The command and the ledger retain their original CAS base.
      result = await activeSession.run(privateContinuation
        ? { ...effectiveRequest, baseRevision: params.request.nextRevision! } : effectiveRequest,
        safeOnEvent, effectiveHostToolCallbacks, { toolSurface, runId });
      const telemetry = activeSession.getLastRunTelemetry();
      if ((privateContinuation || (refinement && continuity === "continued")) && !telemetry.threadForked) {
        continuity = telemetry.forkRequested ? "fork_declined" : "missing_identity";
      }
      if (slot && !repairing && result.snapshot.adapterKind === "codex-cli" && result.snapshot.restoreCapability === "full" &&
          telemetry.repairIdentity && telemetry.repairProvider && result.modelId !== "unknown") {
        repairContext = { identity: telemetry.repairIdentity, provider: telemetry.repairProvider,
          handoff: redactSecrets(JSON.stringify({ ...telemetry.repairProgress,
            progress: result.finalText.slice(-3000), successfulHostActions: telemetry.successfulHostActions }), allSecrets) };
      }
      if (isExecuteMode && !refinement && result.settled && !result.cancelled && !result.errorMessage &&
          telemetry.materializationStrategy === "in-place") sessionBindings.set(activeSession, binding);
      else sessionBindings.delete(activeSession);
    } else if (effectiveEngine === "claude-code") {
      const claudeCfg = chatCli(settings).claude;
      if (!claudeCfg.enabled) {
        throw new Error("本机 Claude Code CLI 尚未启用，请在「设置 → 对话大脑」中先开启连接。");
      }
      const effectiveClaudeModel = stageModelOverride ?? claudeCfg.modelId;
      const session = new ClaudeCodeCodingSession({
        ...(claudeCfg.binaryPath ? { binaryPath: claudeCfg.binaryPath } : {}),
        ...(effectiveClaudeModel ? { modelId: effectiveClaudeModel } : {}),
        ...(claudeCfg.effort ? { effort: claudeCfg.effort } : {}),
        permissionMode: claudeCfg.permissionMode,
        engineId: params.project.engineId,
        ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
        ...continuation("claude-code", effectiveClaudeModel),
      });
      result = await session.run(effectiveRequest, safeOnEvent, effectiveHostToolCallbacks);
    } else if (effectiveEngine === "acp-cli") {
      const acpSettings = settings.acp ?? DEFAULT_ACP_SETTINGS;
      const agentId = resolvedStageTarget?.acpAgentId ?? chatCli(settings).agentId;
      const profile = getAcpAgentProfile(agentId);
      if (!profile) {
        throw new Error(`未找到 ACP 编程代理配置 "${agentId}"。`);
      }
      const agentCfg: AcpAgentSettings = {
        ...DEFAULT_ACP_AGENT_SETTINGS,
        ...(acpSettings.agents?.[agentId] ?? {}),
      };
      if (!agentCfg.enabled) {
        throw new Error(
          `本机 ${profile.displayName} 尚未启用，请在「设置 → 对话大脑」中先开启连接。`,
        );
      }
      const runtimeStateDir = path.join(path.dirname(host.settingsPath), "acp-runtime");
      const effectiveAcpModel = stageModelOverride ?? agentCfg.modelId;
      const session = new AcpCodingSession({
        agentId: profile.id,
        ...(agentCfg.binaryPath ? { binaryPath: agentCfg.binaryPath } : {}),
        ...(effectiveAcpModel ? { modelId: effectiveAcpModel } : {}),
        ...(agentCfg.effort ? { effort: agentCfg.effort } : {}),
        permissionMode: agentCfg.permissionMode,
        sandbox: refinement ? true : agentCfg.sandbox,
        engineId: params.project.engineId,
        toolSurface,
        runtimeStateDir,
        projectId: params.project.projectId,
        ...(stageRouting?.stage ? { deepCreationStage: stageRouting.stage } : {}),
        ...(stageRouting?.deepCreationBudget ? { deepCreationBudget: stageRouting.deepCreationBudget } : {}),
        ...(stageRouting?.blenderCapability ? { blenderCapability: stageRouting.blenderCapability } : {}),
        ...(params.request.stageRouting?.blenderProbePending ? { blenderProbePending: true } : {}),
        ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
        ...continuation(profile.providerId, effectiveAcpModel),
      });
      result = await session.run(effectiveRequest, safeOnEvent, effectiveHostToolCallbacks);
    } else {
      const cachedMeta = findCachedByokModelMetadata(
        host.byokModelsCache,
        byokEffective!.presetId,
        byokEffective!.providerId,
        byokEffective!.modelId,
      );
      // Omit presetId when using a custom provider or explicit built-in baseUrl override so PiCodingSession honors baseUrl directly.
      const useDirectEndpoint =
        byokEffective!.isCustomProvider ||
        (byokEffective!.allowBaseUrlOverride && Boolean(byokEffective!.baseUrl));
      const session = new PiCodingSession({
        cwd: params.request.workspaceDir,
        ...(useDirectEndpoint ? {} : { presetId: byokEffective!.presetId }),
        provider: byokEffective!.providerId,
        modelId: byokEffective!.modelId,
        ...(byokEffective!.baseUrl ? { baseUrl: byokEffective!.baseUrl } : {}),
        apiProtocol: byokEffective!.apiProtocol,
        ...(settings.byok.thinkingLevel ? { thinkingLevel: settings.byok.thinkingLevel } : {}),
        ...(cachedMeta ? { modelMetadata: cachedMeta } : {}),
        ...(byokApiKey ? { apiKey: byokApiKey } : {}),
        engineId: params.project.engineId,
        ...(effectiveHostToolCallbacks ? { hostToolCallbacks: effectiveHostToolCallbacks } : {}),
        ...continuation(byokEffective!.providerId, byokEffective!.modelId),
      });
      result = await session.run(effectiveRequest, safeOnEvent);
    }

    if (refinement && result.settled && !result.cancelled && !result.errorMessage) {
      const owner = await draftOwner();
      const sourceDigest = owner && await draftDigest();
      if (!owner || !sourceDigest || (repairing && owner !== pending?.owner) ||
          owner !== await draftOwner() || signal.aborted) {
        result = { ...result, settled: false, disposition: "failed", errorMessage: "Private author lost draft ownership" };
      } else {
        result = { ...result, privateDraftSourceRev: sourceDigest };
        if (slot && !repairing && !slot.authority.signal.aborted) {
          slot.pending = { binding, snapshotHash: snapshotHash(redactSessionSnapshot(result.snapshot, allSecrets)),
            owner, sourceDigest, assistanceBudgetAvailable, ...(repairContext ? { context: repairContext } : {}) };
        }
      }
    }
    if (awaitingImage && !result.cancelled && result.settled) timer.mark("providerReceipt");
    timer.summary.modelWaitMs = Math.max(0, Date.now() - providerStarted - timer.summary.toolRoundTripMs);
    flushStreamRedactor();
    const redactedResult: CodingRunResult = {
      ...result,
      finalText: redactSecrets(result.finalText, allSecrets),
      snapshot: redactSessionSnapshot(result.snapshot, allSecrets),
      ...(result.plan ? { plan: redactStructuredStrings(result.plan, allSecrets) } : {}),
      ...(result.questionnaire ? { questionnaire: redactStructuredStrings(result.questionnaire, allSecrets) } : {}),
      ...(result.errorMessage
        ? { errorMessage: redactSecrets(result.errorMessage, allSecrets) }
        : {}),
    };
    if (stageRouting && resolvedStageTarget) {
      const verifiedByCallback = stageRouting.verifyStageCompletion
        ? await stageRouting.verifyStageCompletion({
            stage: stageRouting.stage,
            result: redactedResult,
            observedTools: [...observedStageEvidenceTools],
          })
        : undefined;
      const effectiveEvidence: DesktopStageCompletionEvidence = {
        verifiedToolCount: observedStageEvidenceTools.length,
        verifiedToolNames: observedStageEvidenceTools,
        ...stageRouting.completionEvidence, ...verifiedByCallback, turnMode,
      };
      const provisional = buildStageExecutionReceipt({
        stage: stageRouting.stage,
        assignment: resolvedStageTarget.assignment,
        result: redactedResult,
        wallTimeMs: Date.now() - stageStartedAt,
        evidence: effectiveEvidence,
      });
      // Only the Host can seal the output. A failed playtest may be repaired in this attempt.
      const stageReceipt = withAttemptDiagnostics(provisional);
      emitStageReceiptOnce(stageReceipt);
      return {
        ...redactedResult,
        stageReceipt,
        stageAssignment: resolvedStageTarget.assignment,
      };
    }
    return redactedResult;
  } catch (err) {
    flushStreamRedactor();
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), allSecrets);
    if (stageRouting && !stageReceiptEmitted) {
      const isCancelled =
        signal.aborted ||
        (err instanceof Error && (err.name === "AbortError" || /\b(?:abort|aborted|cancel|cancelled)\b/i.test(err.message)));
      const fallbackAssignment: StageModelAssignment =
        resolvedStageTarget?.assignment ??
        StageModelAssignmentSchema.parse({
          stage: stageRouting.stage,
          providerId: stageRouting.preferredProviderId ?? "unassigned",
          modelId: stageRouting.preferredModelId ?? "unassigned",
          capabilities: {
            coding: false,
            toolCalling: false,
            multimodalVision: false,
            blenderScripting: false,
          },
        });
      const errorReceipt = buildStageExecutionReceipt({
        stage: stageRouting.stage,
        assignment: fallbackAssignment,
        wallTimeMs: Date.now() - stageStartedAt,
        status: isCancelled ? "cancelled" : "failed",
        unmetNote: msg || (isCancelled ? "Stage execution cancelled." : "Stage execution failed."),
      });
      emitStageReceiptOnce(withAttemptDiagnostics(errorReceipt));
    }
    const sanitized = new Error(msg);
    if (err instanceof Error && err.name) sanitized.name = err.name;
    throw sanitized;
  }
}

/**
 * Convenience entry point for executing a stage-routed Desktop agent turn with guaranteed
 * structured `StageExecutionReceipt` recording.
 */
export async function runDesktopStagedAgentTurn(
  host: ProviderSessionHost,
  mediaExecutor: DesktopMediaExecutor,
  params: MainAgentTurnRequest,
  stageRouting: DesktopStageRoutingRequest,
  onEvent: (event: RuntimeEvent) => void,
  signal: AbortSignal,
  playSession?: UnifiedHostToolCallbacks["playSession"],
  playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
): Promise<DesktopAgentTurnResult> {
  return runDesktopAgentTurn(
    host,
    mediaExecutor,
    params,
    onEvent,
    signal,
    playSession,
    playtestCandidate,
    stageRouting,
  );
}
