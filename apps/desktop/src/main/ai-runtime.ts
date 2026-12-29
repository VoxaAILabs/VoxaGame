import { modelFailure, providerFailure } from "./ai-runtime/local-3d-failure.js";
import { ReviewUnavailable, reviewFailure, type ReviewPhase } from "@pressmake/protocol";
import { createHash } from "node:crypto";
import type { VisualReviewRequest, VisualReviewUsage } from "../shared/ipc-contract.js";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import {
  BYOK_PRESETS,
  DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS,
  inferFallbackModelCapabilities,
  runCliVisualCritic,
  BackgroundMediaJobManager,
  CodexServerPool,
  codexProjectPoolKey,
  resolveMediaCapabilitiesStatus,
  type ByokConnectionTestResult,
  type ByokModelDiscoveryResult,
  type ByokPresetDefinition,
  type HostToolSurface,
  type MediaJobReadyNotice,
  type UnifiedHostToolCallbacks,
} from "@pressmake/agent";
import {
  MediaJobJournal,
  createLocalBlenderExecutor,
  type LocalBlenderAssetExecutor,
} from "@pressmake/core";
import {
  isDeployCredentialId,
  MAX_VISUAL_REVIEW_FRAMES, MAX_VISUAL_REVIEW_BYTES,
  visualCriticRequestBody,
  type AcpDiscoveryStatus,
  type AiSettings,
  type BlenderAssetExecutor,
  type ByokApiProtocol,
  type ByokPresetId,
  type ClaudeCodeDiscoveryStatus,
  type CodingStageRoutingContext,
  type CodexDiscoveryStatus,
  type ImageAssetGenerationOutcome,
  type MediaAssetOperationResult,
  type MediaCapabilitiesStatus,
  type MediaOperationKind,
  type Model3dGenerationOutcome,
  type RuntimeEvent,
  type SpeechAssetGenerationOutcome,
} from "@pressmake/protocol";
import type { SecretStore, WorkspaceMediaOperationRef } from "@pressmake/studio-host/main";
import { DesktopMediaExecutor } from "./ai-runtime/media-execution.js";
import {
  detectManagedCloudGateway,
  listByokModelsWithCache,
  probeAcpAgentWithCache,
  probeClaudeCodeWithCache,
  probeCodexWithCache,
  redactStructuredStrings,
  resolveDesktopToolSurface,
  testByokWithSettings,
} from "./ai-runtime/probe-and-diagnostics.js";
import {
  runDesktopAgentTurn,
  resolveLocalChat, runLocalChat,
  collectConfiguredDesktopStageCandidates,
  resolveDesktopStageSessionTarget,
  type DesktopAgentTurnResult,
  type DesktopStageRoutingRequest,
} from "./ai-runtime/provider-sessions.js";
import {
  mergeAiSettingsForSave,
  prepareAiSettingsSave,
  readAiSettingsFile,
  writeAiSettingsFileAtomic,
} from "./ai-runtime/settings-store.js";
import type {
  ByokModelCacheEntry,
  CliProbeState,
  CodexAttemptEntry,
  DesktopGodotToolsProvider,
  MainAgentTurnRequest,
  MainAudioGenerationOutcome,
  MainImageGenRequest,
  MainImageGenResult,
  MainModel3dGenRequest,
  MainMusicGenRequest,
  MainSfxGenRequest,
  MainTtsGenRequest,
  MainTtsGenResult,
  ManagedCloudGatewayInfo,
  PinnedTurnState,
  PrivateRepairSlot,
} from "./ai-runtime/types.js";

export {
  detectManagedCloudGateway,
  redactStructuredStrings,
  resolveDesktopToolSurface,
};
export type {
  DesktopGodotToolsProvider,
  MainAgentTurnRequest,
  MainAudioGenerationOutcome,
  MainImageGenRequest,
  MainImageGenResult,
  MainModel3dGenRequest,
  MainMusicGenRequest,
  MainSfxGenRequest,
  MainTtsGenRequest,
  MainTtsGenResult,
  ManagedCloudGatewayInfo,
};

/**
 * Main-process-only AI runtime supervisor:
 * - Persists non-secret AI settings in `userData/ai-settings.json`
 * - Reads provider API keys exclusively from OS `safeStorage` (`SecretStore`) in Main memory;
 *   raw keys NEVER cross into UtilityProcess (`studio-worker`), Renderer, workspace, logs, SQLite, or Codex env!
 * - Routes LLM, image, and speech capabilities through the unified vendor-agnostic Provider Registry
 * - Pins engine & settings per `turnToken` across all self-repair rounds of a single turn
 * - Redacts every outgoing event, result, snapshot, and thrown error before crossing IPC / MessagePort
 */
export class DesktopAiRuntime {
  private readonly settingsPath: string;
  private cachedSettings: AiSettings | null = null;
  private codexProbe: CliProbeState<CodexDiscoveryStatus> = {};
  private claudeProbe: CliProbeState<ClaudeCodeDiscoveryStatus> = {};
  private readonly acpProbes = new Map<string, CliProbeState<AcpDiscoveryStatus>>();
  private readonly byokModelsCache = new Map<string, ByokModelCacheEntry>();
  private settingsWrites: Promise<void> = Promise.resolve();
  private readonly reviewPins = new Map<string, {
    settings: AiSettings; assignments?: CodingStageRoutingContext["stageAssignments"];
    account?: string | null;
    keyFingerprint?: string;
    repairSlot: PrivateRepairSlot;
  }>();
  private readonly privateWriters = new Map<string, { controller: AbortController; done: Promise<void> }>();

  private retireRepair(pin: { repairSlot: PrivateRepairSlot }) {
    pin.repairSlot.authority.abort();
    pin.repairSlot = { authority: pin.repairSlot.authority };
  }

  private readonly local3dPins = new Map<string, string>();
  private readonly pinnedTurnSettings = new Map<string, PinnedTurnState>();
  private readonly codexAttempts = new Map<string, CodexAttemptEntry>();
  private readonly codexPool = new CodexServerPool();
  private readonly backgroundMediaJobs = new BackgroundMediaJobManager();
  private readonly mediaExecutor: DesktopMediaExecutor;

  private readonly libraryRoots: readonly string[];
  private readonly godotToolsProvider?: DesktopGodotToolsProvider | undefined;
  private readonly blenderExecutor?: BlenderAssetExecutor | undefined;
  private readonly disabledBlender: boolean;
  private ownedBlenderExecutor?: LocalBlenderAssetExecutor | undefined;
  private readonly fetchImpl?: typeof fetch | undefined;
  private mediaJobJournal: MediaJobJournal | null = null;
  private disposal?: Promise<void>;

  constructor(
    private readonly secretStore: SecretStore,
    opts?: {
      settingsFilePath?: string;
      libraryRoots?: readonly string[];
      godotToolsProvider?: DesktopGodotToolsProvider;
      blenderExecutor?: BlenderAssetExecutor | null;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.settingsPath =
      opts?.settingsFilePath ?? path.join(app.getPath("userData"), "ai-settings.json");
    this.libraryRoots = opts?.libraryRoots ?? [];
    this.godotToolsProvider = opts?.godotToolsProvider;
    this.disabledBlender = opts?.blenderExecutor === null;
    this.blenderExecutor = opts?.blenderExecutor ?? undefined;
    this.fetchImpl = opts?.fetchImpl;
    this.mediaExecutor = new DesktopMediaExecutor({
      getSettings: () => this.getSettings(),
      getAiSecret: (providerId) => this.getAiSecret(providerId),
      listAiCredentialIds: () => this.listAiCredentialIds(),
      listUnreadableAiCredentialIds: () => this.listUnreadableAiCredentialIds(),
      collectAllStoredSecrets: (extra) => this.collectAllStoredSecrets(extra),
      getOrOpenMediaJobJournal: () => this.getOrOpenMediaJobJournal(),
      artifactCacheRoot: () => this.artifactCacheRoot(),
      backgroundMediaJobs: this.backgroundMediaJobs,
      fetchImpl: this.fetchImpl,
    });
  }

  cancelStageModels(projectId: string, creationJobId: string) {
    for (const [key, pin] of this.reviewPins) {
      const [project, , job] = JSON.parse(key);
      if (project === projectId && job === creationJobId) this.retireRepair(pin);
    }
    this.backgroundMediaJobs.revoke(projectId, (kind, _provider, _slot, operationId) => {
      if (kind !== "model3d" || !operationId) return false;
      const job = this.getOrOpenMediaJobJournal().getJobByOperationId(projectId, kind, operationId);
      return job?.collectionOptions?.stageModel?.creationJobId === creationJobId;
    });
  }

  bindCreatorMediaPolicy(projectId: string, policy: import("@pressmake/protocol").CreatorMediaPolicy) {
    this.mediaExecutor.bindPolicy(projectId, policy, true);
  }

  async invalidateCodexProject(projectId: string, workspaceDir: string): Promise<void> {
    for (const [key, pin] of this.reviewPins) {
      if (JSON.parse(key)[0] === projectId) this.retireRepair(pin);
    }
    const canonical = await realpath(workspaceDir).catch(() => path.resolve(workspaceDir));
    await this.codexPool.invalidateProject(codexProjectPoolKey(projectId, canonical));
  }

  getLibraryRoots(): readonly string[] {
    return this.libraryRoots;
  }

  getBlenderExecutor(): BlenderAssetExecutor | undefined {
    if (this.disabledBlender || this.disposal) return;
    return this.blenderExecutor ?? (this.ownedBlenderExecutor ??= createLocalBlenderExecutor());
  }

  getToolSurface(env: Record<string, string | undefined> = process.env): HostToolSurface {
    return resolveDesktopToolSurface(env);
  }

  async getManagedCloudInfo(
    settings?: AiSettings,
    env: Record<string, string | undefined> = process.env,
  ): Promise<ManagedCloudGatewayInfo> {
    const effectiveSettings = settings ?? (await this.getSettings());
    return detectManagedCloudGateway(effectiveSettings, env);
  }

  private getOrOpenMediaJobJournal(): MediaJobJournal {
    if (this.disposal) throw new Error("Media runtime is shutting down");
    if (!this.mediaJobJournal) {
      const journalPath = path.join(path.dirname(this.settingsPath), "media-jobs.sqlite");
      this.mediaJobJournal = new MediaJobJournal(journalPath);
    }
    return this.mediaJobJournal;
  }

  private artifactCacheRoot(): string {
    return path.join(path.dirname(this.settingsPath), "media-artifacts");
  }

  subscribeMediaJobReady(listener: (notice: MediaJobReadyNotice) => void): () => void {
    return this.backgroundMediaJobs.subscribe(listener);
  }

  readCompletedMediaOperationHashes(
    projectId: string,
    operations: readonly WorkspaceMediaOperationRef[],
  ): Map<string, WorkspaceMediaOperationRef[]> {
    const byHash = new Map<string, WorkspaceMediaOperationRef[]>();
    const journal = this.getOrOpenMediaJobJournal();
    for (const operation of operations) {
      const job = journal.getJobByOperationId(projectId, operation.kind, operation.operationId);
      if (job?.status !== "completed" || !job.contentHash) continue;
      const key = job.contentHash.toLowerCase();
      const existing = byHash.get(key) ?? [];
      existing.push(operation);
      byHash.set(key, existing);
    }
    return byHash;
  }

  disposeAll(): Promise<void> {
    for (const pin of this.reviewPins.values()) pin.repairSlot.authority.abort();
    const writers = [...this.privateWriters.values()];
    for (const writer of writers) writer.controller.abort();
    return this.disposal ??= Promise.allSettled([
      ...writers.map(writer => writer.done),
      this.backgroundMediaJobs.disposeAll(),
      this.codexPool.disposeAll(),
      this.ownedBlenderExecutor?.drainProbes(),
    ]).then(() => {
      this.local3dPins.clear();
      this.pinnedTurnSettings.clear();
      this.reviewPins.clear();
      this.codexAttempts.clear();
      try {
        this.ownedBlenderExecutor?.close();
      } catch {
        // ignore blender executor disposal errors
      }
      this.mediaJobJournal?.close();
      this.mediaJobJournal = null;
    });
  }

  getByokPresets(): readonly ByokPresetDefinition[] {
    return BYOK_PRESETS;
  }

  invalidateByokModelCache(providerId?: string): void {
    if (!providerId) {
      this.byokModelsCache.clear();
      return;
    }
    for (const key of this.byokModelsCache.keys()) {
      if (key.startsWith(`${providerId}:`)) {
        this.byokModelsCache.delete(key);
      }
    }
  }

  private async getAiSecret(providerId: string): Promise<string | null> {
    if (isDeployCredentialId(providerId)) throw new Error("Deployment credentials are reserved");
    return this.secretStore.getSecret(providerId);
  }

  private async listAiCredentialIds(): Promise<string[]> {
    return (await this.secretStore.listConfiguredProviders()).filter((id) => !isDeployCredentialId(id));
  }

  private async listUnreadableAiCredentialIds(): Promise<string[]> {
    if (typeof this.secretStore.listUnreadableProviders !== "function") return [];
    return (await this.secretStore.listUnreadableProviders()).filter((id) => !isDeployCredentialId(id));
  }

  private async collectAllStoredSecrets(extra?: string | null): Promise<string[]> {
    const out: string[] = [];
    if (extra) out.push(extra);
    try {
      const providers = await this.listAiCredentialIds();
      for (const p of providers) {
        const s = await this.getAiSecret(p).catch(() => null);
        if (s) out.push(s);
      }
    } catch {
      // ignore listing errors
    }
    return out;
  }

  async listByokModels(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
    forceRefresh?: boolean;
  }): Promise<ByokModelDiscoveryResult> {
    return listByokModelsWithCache(
      {
        getSettings: () => this.getSettings(),
        getAiSecret: (providerId) => this.getAiSecret(providerId),
        collectAllStoredSecrets: (extra) => this.collectAllStoredSecrets(extra),
        byokModelsCache: this.byokModelsCache,
        fetchImpl: this.fetchImpl,
      },
      overrides,
    );
  }

  async getSettings(): Promise<AiSettings> {
    if (this.cachedSettings) return this.cachedSettings;
    const loaded = await readAiSettingsFile(this.settingsPath);
    this.cachedSettings ??= loaded;
    return this.cachedSettings;
  }

  async saveSettings(raw: unknown, activeProjectId?: string): Promise<AiSettings> {
    const prepared = prepareAiSettingsSave(raw);
    const write = this.settingsWrites.then(async () => {
      const saved = await this.getSettings();
      const next = mergeAiSettingsForSave(saved, prepared, activeProjectId);
      await writeAiSettingsFileAtomic(this.settingsPath, next);
      this.cachedSettings = next;
      // Preserve the job's original model/effort, but never restore an author
      // thread across a change in live Codex permissions or routing.
      for (const [key, pin] of this.reviewPins) {
        const [projectId] = JSON.parse(key);
        const route = ({ projectPermissions, ...config }: AiSettings["codex"]) =>
          JSON.stringify([config, projectPermissions[projectId]]);
        if (saved.activeEngine !== next.activeEngine || saved.customInstructions !== next.customInstructions ||
            JSON.stringify(saved.mediaDefaults) !== JSON.stringify(next.mediaDefaults) ||
            JSON.stringify(saved.providers) !== JSON.stringify(next.providers) ||
            route(saved.codex) !== route(next.codex)) this.retireRepair(pin);
      }
      this.codexProbe = {};
      this.claudeProbe = {};
      this.acpProbes.clear();
      if (prepared.hasProviders || prepared.hasCustomProviders) {
        this.byokModelsCache.clear();
      }
      await this.codexPool.retireAll();
      return next;
    });
    this.settingsWrites = write.then(() => undefined, () => undefined);
    return write;
  }

  async probeCodex(opts?: { binaryPath?: string; forceRefresh?: boolean }): Promise<CodexDiscoveryStatus> {
    return probeCodexWithCache(
      {
        getSettings: () => this.getSettings(),
        getCachedSettings: () => this.cachedSettings,
        getProbeState: () => this.codexProbe,
      },
      opts,
    );
  }

  async testByok(overrides?: {
    presetId?: ByokPresetId;
    providerId?: string;
    modelId?: string;
    baseUrl?: string;
    apiProtocol?: ByokApiProtocol;
  }): Promise<ByokConnectionTestResult> {
    return testByokWithSettings(
      {
        getSettings: () => this.getSettings(),
        getAiSecret: (providerId) => this.getAiSecret(providerId),
        collectAllStoredSecrets: (extra) => this.collectAllStoredSecrets(extra),
        fetchImpl: this.fetchImpl,
      },
      overrides,
    );
  }

  releaseTurnPin(turnToken?: string): void {
    if (!turnToken) return;
    this.local3dPins.delete(turnToken);
    for (const pin of this.reviewPins.values()) {
      if (pin.repairSlot.turnToken === turnToken) this.retireRepair(pin);
    }
    this.pinnedTurnSettings.delete(turnToken);
    for (const [key, attempt] of this.codexAttempts) {
      if (attempt.turnToken === turnToken) this.codexAttempts.delete(key);
    }
  }

  private async pinReview(
    scope: Pick<VisualReviewRequest["scope"], "projectId" | "projectSessionId" | "jobId">,
    assignments?: CodingStageRoutingContext["stageAssignments"],
  ) {
    const key = JSON.stringify([scope.projectId, scope.projectSessionId, scope.jobId]);
    const existing = this.reviewPins.get(key);
    if (existing) {
      // Keep the in-flight job's startup snapshot pinned and refresh LRU order so
      // mid-job settings saves (media tweaks, next-turn model switches, etc.) never
      // abort or cross-route an active CreationJob.
      this.reviewPins.delete(key);
      this.reviewPins.set(key, existing);
      return existing;
    }
    const settings = await this.getSettings();
    const afterAwait = this.reviewPins.get(key);
    if (afterAwait) {
      this.reviewPins.delete(key);
      this.reviewPins.set(key, afterAwait);
      return afterAwait;
    }
    const pin: {
      settings: AiSettings;
      assignments?: CodingStageRoutingContext["stageAssignments"];
      account?: string | null;
      keyFingerprint?: string;
      repairSlot: PrivateRepairSlot;
    } = {
      settings: structuredClone(settings),
      repairSlot: { authority: new AbortController() },
      assignments: structuredClone(assignments),
    };
    if (this.reviewPins.size >= 32) {
      const oldestKey = this.reviewPins.keys().next().value;
      if (oldestKey !== undefined) {
        this.reviewPins.get(oldestKey)?.repairSlot.authority.abort();
        this.reviewPins.delete(oldestKey);
      }
    }
    this.reviewPins.set(key, pin);
    return pin;
  }

  async runVisualReview(request: VisualReviewRequest, signal: AbortSignal, onActivity?: () => void) {
    const started = Date.now();
    let phase: ReviewPhase = "input";
    let usage: VisualReviewUsage | undefined;
    let byokTimedOut = false;
    const byokWatchdog = new AbortController();
    let byokTimer: NodeJS.Timeout | undefined;
    const clearByokTimer = () => {
      if (byokTimer) {
        clearTimeout(byokTimer);
        byokTimer = undefined;
      }
    };
    const isTimeoutReason = (value: unknown) =>
      Boolean(value && typeof value === "object" && (value as { name?: unknown }).name === "TimeoutError");
    try {
      const { scope, frames, systemPrompt, userPrompt } = request;
      const unavailable = () => new Error("critic_unavailable");
      if (!scope.projectId || !scope.projectSessionId || !scope.jobId || !Number.isSafeInteger(scope.revision) ||
          scope.revision <= 0 || !/^[a-f0-9]{64}$/i.test(scope.artifactDigestHex) ||
          !frames.length || frames.length > MAX_VISUAL_REVIEW_FRAMES || systemPrompt.length + userPrompt.length > 128_000 ||
          frames.reduce((n, f) => n + Buffer.byteLength(f.base64, "base64"), 0) > MAX_VISUAL_REVIEW_BYTES ||
          frames.some(f => !/^image\/(png|jpeg|webp)$/.test(f.mimeType) || !f.base64 ||
            !/^[a-zA-Z0-9+/]+={0,2}$/.test(f.base64))) throw unavailable();
      signal.throwIfAborted();
      phase = "routing";
      const pin = await this.pinReview(scope);
      const { settings, assignments } = pin;
      const configuredProviders = await this.listAiCredentialIds();
      const active = collectConfiguredDesktopStageCandidates({ settings, configuredProviders,
        byokModelsCache: this.byokModelsCache }).find(c => c.isActiveDefault);
      const explicit = assignments?.["visual-critic"];
      // A configured but inactive credential is not consent to send screenshots or start billing.
      const permitted = new Set([explicit?.providerId, explicit?.fallbackProviderId, active?.providerId].filter(Boolean));
      if (!permitted.size || explicit?.shadowOnly) throw unavailable();
      const resolved = await resolveDesktopStageSessionTarget({
        host: { getAiSecret: id => permitted.has(id) ? this.getAiSecret(id) : Promise.resolve(null),
          byokModelsCache: this.byokModelsCache },
        settings, stage: "visual-critic", configuredProviders: configuredProviders.filter(id => permitted.has(id)),
        ...(assignments ? { stageAssignments: assignments } : {}),
        ...(active ? { preferredProviderId: active.providerId } : {}),
      });
      if (!resolved.ok || !permitted.has(resolved.target.providerId)) throw unavailable();
      const { providerId, modelId, byokEndpoint, byokApiKey } = resolved.target;
      const input = { systemPrompt, userPrompt, frames };
      let text: string;
      if (providerId === "antigravity-cli" || providerId === "codex-cli") {
        const binaryPath = providerId === "antigravity-cli"
          ? settings.acp?.agents?.antigravity?.binaryPath : settings.codex.binaryPath;
        phase = "probe";
        const probeOpts = { ...(binaryPath ? { binaryPath } : {}), forceRefresh: true };
        if (providerId === "antigravity-cli") {
          const probe = await this.probeAcpAgent({ agentId: "antigravity", ...probeOpts });
          if (!probe.signedIn || !probe.compatible || !probe.supportsImages) throw unavailable();
        } else {
          const probe = await this.probeCodex(probeOpts);
          if (!probe.signedIn || !probe.compatible || (pin.account && pin.account !== probe.accountEmail)) throw unavailable();
          pin.account = probe.accountEmail;
        }
        signal.throwIfAborted();
        onActivity?.();
        const effort = providerId === "codex-cli" ? settings.codex.reasoningEffort : settings.acp?.agents?.antigravity?.effort;
        text = await runCliVisualCritic({
          providerId,
          modelId,
          timeoutMs: DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS,
          ...(binaryPath ? { binaryPath } : {}),
          ...(effort ? { effort } : {}),
          ...(onActivity ? { onActivity } : {}),
          onUsage: u => { usage = u; },
        }, input, signal);
      } else {
        phase = "identity";
        if (!byokEndpoint || !byokApiKey || byokEndpoint.providerId !== providerId) throw unavailable();
        const fingerprint = createHash("sha256").update(byokApiKey).digest("hex");
        if (pin.keyFingerprint && pin.keyFingerprint !== fingerprint) throw unavailable();
        pin.keyFingerprint = fingerprint;
        const base = byokEndpoint.baseUrl || BYOK_PRESETS.find(p => p.providerId === providerId)?.defaultBaseUrl;
        if (!base) throw unavailable();
        const protocol = byokEndpoint.apiProtocol;
        const google = protocol === "google-generative-ai";
        const anthropic = protocol === "anthropic-messages";
        const responses = protocol === "openai-responses";
        const endpoint = base.replace(/\/+$/, "") + (google ? "/models/" + encodeURIComponent(modelId) + ":generateContent"
          : anthropic ? (/\/v1\/?$/.test(base) ? "/messages" : "/v1/messages")
          : responses ? "/responses" : "/chat/completions");
        const url = new URL(endpoint);
        if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw unavailable();
        signal.throwIfAborted();
        onActivity?.();
        phase = "provider";
        const body = visualCriticRequestBody(protocol, modelId, systemPrompt, userPrompt, frames);
        const level = settings.byok.thinkingLevel;
        if (level) {
          const caps = inferFallbackModelCapabilities(modelId, protocol);
          const supported = caps.thinkingLevelMap ? caps.thinkingLevelMap[level] : caps.reasoning ? level : undefined;
          if (supported && google && caps.thinkingLevelMap && body.generationConfig) {
            Object.assign(body.generationConfig, { thinkingConfig: { thinkingLevel: supported.toUpperCase() } });
          } else if (supported && anthropic && caps.thinkingLevelMap) {
            Object.assign(body, { thinking: { type: "adaptive" }, output_config: { effort: supported } });
          } else if (supported && !google && !anthropic && level !== "max") {
            const effort = level === "off" ? "none" : supported;
            Object.assign(body, responses ? { reasoning: { effort } } : { reasoning_effort: effort, temperature: undefined });
          }
        }
        const armByokWatchdog = () => {
          clearByokTimer();
          if (signal.aborted || byokTimedOut) return;
          byokTimer = setTimeout(() => {
            byokTimedOut = true;
            byokWatchdog.abort(new DOMException("Visual review HTTP provider stalled", "TimeoutError"));
          }, DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS);
          byokTimer.unref?.();
        };
        const requestSignal = AbortSignal.any([signal, byokWatchdog.signal]);
        armByokWatchdog();
        const result = await (this.fetchImpl ?? fetch)(url, {
          method: "POST", signal: requestSignal, redirect: "error",
          headers: { "content-type": "application/json", ...(google ? { "x-goog-api-key": byokApiKey }
            : anthropic ? { "x-api-key": byokApiKey, "anthropic-version": "2023-06-01" }
            : { authorization: "Bearer " + byokApiKey }) },
          body: JSON.stringify(body),
        });
        armByokWatchdog();
        onActivity?.();
        if (!result.ok) {
          void result.body?.cancel().catch(() => {});
          throw Object.assign(unavailable(), { code: "HTTP_" + result.status });
        }
        phase = "response";
        let data: {
          choices?: { message?: { content?: string } }[];
          output?: { content?: { text?: string }[] }[];
          content?: { text?: string }[];
          candidates?: { content?: { parts?: { text?: string }[] } }[];
          usage?: {
            prompt_tokens?: number; completion_tokens?: number;
            input_tokens?: number; output_tokens?: number;
            cache_read_input_tokens?: number;
            prompt_tokens_details?: { cached_tokens?: number };
            input_tokens_details?: { cached_tokens?: number };
          };
          usageMetadata?: {
            promptTokenCount?: number; candidatesTokenCount?: number;
            totalTokenCount?: number; cachedContentTokenCount?: number;
          };
        };
        if (result.body && typeof result.body.getReader === "function") {
          const reader = result.body.getReader();
          const decoder = new TextDecoder();
          let raw = "";
          const stop = () => { void reader.cancel().catch(() => {}); };
          requestSignal.addEventListener("abort", stop, { once: true });
          try {
            requestSignal.throwIfAborted();
            for (;;) {
              const chunk = await reader.read();
              requestSignal.throwIfAborted();
              if (chunk.done) break;
              if (!chunk.value?.byteLength) continue;
              const text = decoder.decode(chunk.value, { stream: true });
              raw += text;
              if (!text.trim()) continue;
              armByokWatchdog();
              onActivity?.();
            }
          } finally {
            requestSignal.removeEventListener("abort", stop);
            reader.releaseLock();
          }
          raw += decoder.decode();
          data = JSON.parse(raw) as typeof data;
        } else {
          data = await result.json() as typeof data;
        }
        clearByokTimer();
        text = (google ? data.candidates?.[0]?.content?.parts?.map(p => p.text).join("") :
          anthropic ? data.content?.map(p => p.text).join("") :
          responses ? data.output?.flatMap(item => item.content?.map(p => p.text) ?? []).join("") :
          data.choices?.[0]?.message?.content) ?? "";
        const inTokens = Math.max(0, Math.floor(
          data.usageMetadata?.promptTokenCount ?? data.usage?.input_tokens ?? data.usage?.prompt_tokens ?? 0));
        const outTokens = Math.max(0, Math.floor(
          data.usageMetadata?.candidatesTokenCount ?? data.usage?.output_tokens ?? data.usage?.completion_tokens ?? 0));
        const cachedTokens = Math.max(0, Math.floor(
          data.usageMetadata?.cachedContentTokenCount ?? data.usage?.cache_read_input_tokens ??
          data.usage?.input_tokens_details?.cached_tokens ?? data.usage?.prompt_tokens_details?.cached_tokens ?? 0));
        if (inTokens > 0 || outTokens > 0 || text.trim()) {
          usage = {
            providerId,
            modelId,
            inputTokens: inTokens,
            outputTokens: outTokens,
            ...(cachedTokens > 0 ? { cachedInputTokens: cachedTokens } : {}),
            costUsd: 0,
          };
        }
        if (text.includes(byokApiKey)) throw unavailable();
      }
      signal.throwIfAborted();
      if (!text || text.length > 128_000) throw unavailable();
      return { modelId, text, ...(usage ? { usage } : {}) };
    } catch (error) {
      clearByokTimer();
      let failure: ReviewUnavailable;
      if (byokTimedOut) {
        failure = reviewFailure(byokWatchdog.signal.reason, "provider", started);
      } else if (error instanceof ReviewUnavailable) {
        failure = error;
      } else if (signal.aborted) {
        failure = isTimeoutReason(signal.reason)
          ? reviewFailure(signal.reason, phase, started)
          : reviewFailure(signal.reason ?? error, "cancelled", started);
      } else {
        failure = reviewFailure(error, phase, started);
      }
      if (usage) {
        (failure as ReviewUnavailable & { reviewUsage?: VisualReviewUsage }).reviewUsage = usage;
      }
      throw failure;
    } finally {
      clearByokTimer();
    }
  }

  private async localChatRoute(forceRefresh: boolean) {
    return resolveLocalChat(await this.getSettings(), {
      byokModelsCache: this.byokModelsCache, getAiSecret: id => this.getAiSecret(id),
      probeCodex: () => this.probeCodex({ forceRefresh }),
      probeClaudeCode: () => this.probeClaudeCode({ forceRefresh }),
      probeAcpAgent: opts => this.probeAcpAgent({ ...opts, forceRefresh }),
    });
  }

  async probeLocal3dModel(jobId?: string) {
    const route = await this.localChatRoute(Boolean(jobId));
    if (jobId && !this.disposal) this.local3dPins.set(jobId, route.fingerprint);
    return route.info;
  }

  async runAgentTurn(
    params: MainAgentTurnRequest,
    onEvent: (event: RuntimeEvent) => void,
    signal: AbortSignal,
    playSession?: UnifiedHostToolCallbacks["playSession"],
    playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
    stageRouting?: DesktopStageRoutingRequest,
  ): Promise<DesktopAgentTurnResult> {
    if (params.purpose === "local-3d") {
      try {
        if (!params.turnToken || playSession || playtestCandidate || stageRouting) {
          throw modelFailure(undefined, { modelSubreason: "invalid_isolated_request" });
        }
        const route = await this.localChatRoute(false);
        const secrets = await this.collectAllStoredSecrets();
        if (this.local3dPins.get(params.turnToken) !== route.fingerprint) {
          throw modelFailure(route, { modelSubreason: "route_pin_changed" });
        }
        return await runLocalChat(route, params, signal, secrets);
      } catch (error) {
        signal.throwIfAborted();
        throw providerFailure(error);
      }
    }
    const rawStage: CodingStageRoutingContext | undefined =
      params.stageRouting ?? params.request.stageRouting;
    if (params.request.stageRouting?.isolatedRefinement &&
        (params.request.command.projectId !== params.project.projectId || !rawStage?.isolatedRefinement ||
          rawStage.projectSessionId !== params.request.stageRouting.projectSessionId ||
          rawStage.jobId !== params.request.stageRouting.jobId)) throw new Error("Mismatched private repair owner");
    const pin = rawStage?.jobId && rawStage.projectSessionId
      ? await this.pinReview({ projectId: params.project.projectId, jobId: rawStage.jobId,
        projectSessionId: rawStage.projectSessionId }, rawStage.stageAssignments) : undefined;
    // The host may supply the budget only at job startup. Loss of that
    // optional field in later routing must never create spending authority.
    if (pin && [rawStage, params.request.stageRouting, stageRouting].some(stage =>
        stage?.deepCreationBudget?.maxCostUsd !== undefined || stage?.deepCreationBudget?.maxRefinementRounds === 0)) {
      pin.repairSlot.budgetLimited = true;
    }
    const effectiveAssignments = pin?.assignments ?? rawStage?.stageAssignments;
    const effectiveStageRouting: DesktopStageRoutingRequest | undefined =
      stageRouting ??
      (rawStage
        ? {
            stage: rawStage.stage,
            ...(rawStage.stageAssignment ? { stageAssignment: rawStage.stageAssignment } : {}),
            ...(effectiveAssignments ? { stageAssignments: effectiveAssignments } : {}),
            ...(rawStage.preferredProviderId
              ? { preferredProviderId: rawStage.preferredProviderId }
              : {}),
            ...(rawStage.preferredModelId ? { preferredModelId: rawStage.preferredModelId } : {}),
            ...(rawStage.deepCreationBudget
              ? { deepCreationBudget: rawStage.deepCreationBudget }
              : {}),
            ...(rawStage.blenderCapability
              ? { blenderCapability: rawStage.blenderCapability }
              : {}),
            ...(rawStage.boundedContextPrompt
              ? { boundedContextPrompt: rawStage.boundedContextPrompt }
              : {}),
          }
        : undefined);
    const blenderExecutor = effectiveStageRouting ? undefined : this.getBlenderExecutor();
    const writer = rawStage?.isolatedRefinement ? path.resolve(params.request.workspaceDir) : undefined;
    if (writer && this.privateWriters.has(writer)) throw new Error("Private draft already has an active author");
    let release: (() => void) | undefined;
    if (writer) {
      if (this.disposal) throw new Error("Runtime is closing");
      if (pin && params.turnToken) pin.repairSlot.turnToken = params.turnToken;
      const controller = new AbortController();
      const done = new Promise<void>(resolve => { release = resolve; });
      this.privateWriters.set(writer, { controller, done });
      signal = AbortSignal.any([signal, controller.signal]);
    }
    try {
      return await runDesktopAgentTurn(
        {
          settingsPath: this.settingsPath,
          libraryRoots: this.libraryRoots,
          godotToolsProvider: this.godotToolsProvider,
          ...(blenderExecutor ? { blenderExecutor } : {}),
          pinnedTurnSettings: this.pinnedTurnSettings,
          codexAttempts: this.codexAttempts,
          codexPool: this.codexPool,
          ...(pin && rawStage?.isolatedRefinement ? { repairSlot: pin.repairSlot } : {}),
          backgroundMediaJobs: this.backgroundMediaJobs,
          byokModelsCache: this.byokModelsCache,
          getSettings: () => pin ? Promise.resolve(pin.settings) : this.getSettings(),
          getAiSecret: (providerId) => this.getAiSecret(providerId),
          listAiCredentialIds: () => this.listAiCredentialIds(),
          listUnreadableAiCredentialIds: () => this.listUnreadableAiCredentialIds(),
          collectAllStoredSecrets: (extra) => this.collectAllStoredSecrets(extra),
          getOrOpenMediaJobJournal: () => this.getOrOpenMediaJobJournal(),
        },
        this.mediaExecutor,
        params,
        onEvent,
        signal,
        playSession,
        playtestCandidate,
        effectiveStageRouting,
      );
    } finally {
      if (writer) this.privateWriters.delete(writer);
      release?.();
    }
  }

  async probeClaudeCode(opts?: {
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<ClaudeCodeDiscoveryStatus> {
    return probeClaudeCodeWithCache(
      {
        getSettings: () => this.getSettings(),
        getCachedSettings: () => this.cachedSettings,
        getProbeState: () => this.claudeProbe,
      },
      opts,
    );
  }

  async probeAcpAgent(opts?: {
    agentId?: string;
    binaryPath?: string;
    forceRefresh?: boolean;
  }): Promise<AcpDiscoveryStatus> {
    return probeAcpAgentWithCache(
      {
        getSettings: () => this.getSettings(),
        getCachedSettings: () => this.cachedSettings,
        acpProbes: this.acpProbes,
      },
      opts,
    );
  }

  async getMediaCapabilities(): Promise<MediaCapabilitiesStatus> {
    const settings = await this.getSettings();
    const [configuredProviders, unreadableSecretProviders] = await Promise.all([
      this.listAiCredentialIds(),
      this.listUnreadableAiCredentialIds().catch(() => [] as string[]),
    ]);
    return resolveMediaCapabilitiesStatus({
      settings,
      configuredProviders,
      unreadableSecretProviders,
    });
  }

  async generateImage(
    params: MainImageGenRequest,
    signal: AbortSignal,
  ): Promise<MainImageGenResult> {
    const settings = await this.getSettings();
    return this.mediaExecutor.generateImageWithSettings(settings, params, signal);
  }

  async generateImageOperation(
    params: MainImageGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<ImageAssetGenerationOutcome> {
    const settings = await this.getSettings();
    return this.mediaExecutor.generateImageOperationWithSettings(settings, params, signal, opts);
  }

  async recoverWorkerImage(
    projectId: string,
    operationId: string,
    signal: AbortSignal,
    opts?: { caller?: "agent" | "workbench" | "system" },
  ): Promise<ImageAssetGenerationOutcome> {
    return this.mediaExecutor.recoverWorkerImage(projectId, operationId, signal, opts);
  }

  async generateTts(
    params: MainTtsGenRequest,
    signal: AbortSignal,
  ): Promise<MainTtsGenResult> {
    const settings = await this.getSettings();
    return this.mediaExecutor.generateTtsWithSettings(settings, params, signal);
  }

  async generateTtsOperation(
    params: MainTtsGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<SpeechAssetGenerationOutcome> {
    const settings = await this.getSettings();
    return this.mediaExecutor.generateTtsOperationWithSettings(settings, params, signal, opts);
  }

  async generateSfx(
    params: MainSfxGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MainAudioGenerationOutcome> {
    return this.mediaExecutor.generateSfx(params, signal, opts);
  }

  async generateMusic(
    params: MainMusicGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<MainAudioGenerationOutcome> {
    return this.mediaExecutor.generateMusic(params, signal, opts);
  }

  bindMasterAccount(resolve: () => Promise<string | null>) {
    this.mediaExecutor.bindMasterAccount(resolve);
  }

  privateVoxaMaster(projectId: string, action: import("./ai-runtime/voxa-private-masters.js").MasterAction) {
    return this.mediaExecutor.privateVoxaMaster(projectId, action);
  }

  async generateModel3d(
    params: MainModel3dGenRequest,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string },
  ): Promise<Model3dGenerationOutcome> {
    return this.mediaExecutor.generateModel3dWithSettings(await this.getSettings(), params, signal, opts);
  }

  async resumeMediaOperation(
    projectId: string,
    kind: MediaOperationKind,
    operationId: string,
    signal: AbortSignal,
    opts?: { waitBudgetMs?: number; noticeScope?: string; caller?: "agent" | "workbench" | "system" },
  ): Promise<MediaAssetOperationResult> {
    return this.mediaExecutor.resumeMediaOperation(projectId, kind, operationId, signal, opts);
  }
}
