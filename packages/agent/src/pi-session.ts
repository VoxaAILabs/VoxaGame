import type { Api, AssistantMessage, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createExtensionRuntime,
  formatSkillsForPrompt,
  loadSkills,
  type AgentSession,
  type AgentSessionEvent,
  type FileEntry,
  type LoadExtensionsResult,
  type ResourceDiagnostic,
  type ResourceLoader,
  type SessionEntry,
  type SessionHeader,
  type Skill,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import {
  MAX_REFERENCE_IMAGE_ATTACHMENTS,
  MAX_REFINEMENT_ORIGINALS,
  MAX_REFERENCE_IMAGE_BASE64_CHARS,
  MAX_REFERENCE_IMAGE_RAW_BYTES,
  PiSessionSnapshotSchema,
  formatEditObservations,
  formatQuestionnaireAnswers,
  resolveEffectiveTurnEffort,
  type ByokApiProtocol,
  type ByokPresetId,
  type ByokThinkingLevel,
  type CodingSkill,
  type CodingRunRequest,
  type CodingRunResult,
  type CodingSession,
  type ExecutionPlanProposal,
  type RuntimeEvent,
  type SessionSnapshot,
  type TurnQuestionnaire,
} from "@pressmake/protocol";
import { createConfiguredModelRuntime, type ByokModelCapabilitiesMetadata } from "./byok-presets.js";
import { formatStagedSkillsReadHint, stageCodingSkills } from "./coding-skills.js";
import { AgentWaitStateTracker } from "./wait-state-tracker.js";
import {
  DEFAULT_AGENT_MEDIA_WAIT_BUDGET_MS,
  createUnifiedPiHostTools,
  READ_ONLY_TOOLS,
  type UnifiedHostToolCallbacks,
} from "./host-tools.js";
import { downscalePngDataUrlForAi } from "./media-tools.js";
import { StreamingSecretRedactor, redactSecrets, redactSessionSnapshot } from "./redact.js";
import { extractPortableTranscript, formatTranscriptHandoffPrefix } from "./snapshot-transcript.js";
import { createStage1WorkspaceTools } from "./tools.js";

// Store captions and answers beside the message, outside the text quoted by
// portable history and compact summaries. Pi sees them alongside the images.
type PiHistoryEntry = SessionEntry & { pressmakeCreatorContext?: string };

interface CreatorReference { name: string; index: number }

function referenceCaption(refs: CreatorReference[], history = false, refining = false): string {
  const labels = refs.map(({ name, index }, i) => `${(history ? i : index) + 1}=${JSON.stringify(name)}`);
  return labels.length ? `[Attached ${refining ? "author review" : "creator reference"} images (${labels.length}): ${labels.join(", ")}]` : "";
}

// Pi normalizes images in order but can omit an invalid image without giving
// its index. In that case only pair surviving bytes we can identify exactly.
function matchReferences(refs: CreatorReference[], input: ImageContent[], received: ImageContent[]) {
  if (input.length === received.length) return refs;
  let next = 0;
  return refs.flatMap(({ name, index }) => {
    const found = received.findIndex((image, i) => i >= next && image.data === input[index]?.data);
    if (found < 0) return [];
    next = found + 1;
    return [{ name, index: found }];
  });
}

const HOST_STEP = "Host continuation of the preceding request.";
const MAX_STAGE_IMAGE_BYTES = MAX_REFERENCE_IMAGE_RAW_BYTES;
export const MAX_PI_LENGTH_CONTINUATIONS = 5;

function parseStageScreenshotImage(dataUrl?: string): ImageContent | null {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) return null;
  const mimeType = match[1]!.toLowerCase();
  const data = match[2]!.replace(/\s+/g, "");
  if (!data || data.length > MAX_REFERENCE_IMAGE_BASE64_CHARS) return null;
  const decodedBytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  if (decodedBytes <= 0 || decodedBytes > MAX_STAGE_IMAGE_BYTES) return null;
  return { type: "image", data, mimeType };
}

function truncateSingleLine(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function tailThinkingSnippet(raw: string, maxLen = 280): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `…${collapsed.slice(collapsed.length - (maxLen - 1)).trimStart()}`;
}

export interface PiCodingSessionOptions {
  isolatedText?: boolean;
  cwd: string;
  provider: string;
  modelId: string;
  presetId?: ByokPresetId;
  baseUrl?: string;
  apiProtocol?: ByokApiProtocol;
  thinkingLevel?: ByokThinkingLevel;
  modelMetadata?: ByokModelCapabilitiesMetadata;
  apiKey?: string;
  model?: Model<Api>;
  modelRuntime?: ModelRuntime;
  skills?: readonly CodingSkill[];
  extraTools?: ToolDefinition<any, any, any>[];
  engineId?: string;
  hostToolCallbacks?: UnifiedHostToolCallbacks;
  initialSnapshot?: SessionSnapshot;
  /** Disable auto-retry inside tests or customize retry count. */
  retrySettings?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number };
  /** Optional silence-notice thresholds (defaults: 20s quiet, 150s extended; exposed for tests). */
  waitQuietMs?: number;
  waitExtendedMs?: number;
}

interface ActiveAttemptState {
  attemptId: string;
  session: AgentSession | null;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
  aborted: boolean;
}

/**
 * Strictly isolated Pi `ResourceLoader` with ZERO filesystem auto-discovery:
 * - Never scans `~/.pi`, ancestor directories, `AGENTS.md`, `SYSTEM.md`, or `APPEND_SYSTEM.md`
 * - Uses the app's literal system prompt and the validated skill files staged for this turn
 * - Disables all extensions, MCP, themes, prompt templates, and external context files
 */
export class IsolatedPressMakeResourceLoader implements ResourceLoader {
  private readonly emptyExtensions: LoadExtensionsResult = {
    extensions: [],
    errors: [],
    runtime: createExtensionRuntime(),
  };
  private loadedSkills: Skill[] = [];
  private skillDiagnostics: ResourceDiagnostic[] = [];

  constructor(
    private readonly systemPrompt: string,
    private readonly explicitSkillFiles: ReadonlyMap<string, string> = new Map(),
  ) {}

  getExtensions(): LoadExtensionsResult {
    return this.emptyExtensions;
  }

  getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
    return { skills: this.loadedSkills, diagnostics: this.skillDiagnostics };
  }

  getPrompts() {
    return { prompts: [], diagnostics: [] };
  }

  getThemes() {
    return { themes: [], diagnostics: [] };
  }

  getAgentsFiles() {
    return { agentsFiles: [] };
  }

  getSystemPrompt(): string | undefined {
    return this.systemPrompt;
  }

  getSystemPromptSource(): { path: string } | undefined {
    return undefined;
  }

  getAppendSystemPrompt(): string[] {
    const catalog = formatSkillsForPrompt(this.loadedSkills, "indirect").trim();
    return catalog ? [`Use read_file with the exact listed path to read a skill.\n\n${catalog}`] : [];
  }

  getAppendSystemPromptSources(): Array<{ path: string }> {
    return [];
  }

  extendResources(): void {
    // Explicitly ignored: extensions cannot inject external resources
  }

  async reload(): Promise<void> {
    const cwd = process.cwd();
    const loaded = loadSkills({ cwd, agentDir: cwd, includeDefaults: false, skillPaths: [...this.explicitSkillFiles.keys()] });
    this.loadedSkills = loaded.skills;
    this.skillDiagnostics = loaded.diagnostics;
  }
}

/**
 * Anti-corruption wrapper around `@earendil-works/pi-coding-agent@1.3.0`.
 * Enforces:
 * 1) Strict `IsolatedPressMakeResourceLoader` (zero external auto-discovery or `APPEND_SYSTEM.md`)
 * 2) Restricted Stage 1 tools only (`noTools: "builtin"` -> no arbitrary shell)
 * 3) Explicit `activeLeafId` persistence & `branch(leafId)` / `resetLeaf()` on restore so
 *    failed branches NEVER resurrect
 * 4) Attempt registration & AbortSignal subscription BEFORE first `await`, outer `finally` cleanup
 * 5) Mandatory `agent_settled` observation on `"started"` runs & explicit `"handled"` disposition
 */
export class PiCodingSession implements CodingSession {
  readonly adapterKind = "pi-sdk" as const;

  private sessionManager: SessionManager;
  private modelRuntime: ModelRuntime | null = null;
  private activeAttempt: ActiveAttemptState | null = null;
  private readonly settledPromises = new Map<string, Promise<void>>();
  private activeSession: AgentSession | null = null;

  private resolvedModel: Model<Api> | null = null;
  private pendingCrossEngineHandoff: string | null = null;
  private readonly creatorContext = new WeakMap<object, string | null>();

  constructor(private readonly options: PiCodingSessionOptions) {
    if (options.initialSnapshot && options.initialSnapshot.adapterKind === "pi-sdk") {
      this.sessionManager = buildSessionManagerFromSnapshot(options.cwd, options.initialSnapshot);
    } else {
      this.sessionManager = SessionManager.inMemory(options.cwd);
      this.pendingCrossEngineHandoff = extractExternalHandoffPrefix(options.initialSnapshot);
    }
  }

  /** Exposed strictly for internal diagnostics & unit tests. */
  getInternalSessionManager(): SessionManager {
    return this.sessionManager;
  }

  private async ensureModelRuntime(): Promise<{ runtime: ModelRuntime; model: Model<Api> }> {
    if (!this.modelRuntime) {
      if (this.options.modelRuntime) {
        this.modelRuntime = this.options.modelRuntime;
        if (this.options.apiKey) {
          await this.modelRuntime.setRuntimeApiKey(this.options.provider, this.options.apiKey);
        }
      } else {
        const configured = await createConfiguredModelRuntime({
          providerId: this.options.provider,
          modelId: this.options.modelId,
          ...(this.options.presetId ? { presetId: this.options.presetId } : {}),
          ...(this.options.baseUrl ? { baseUrl: this.options.baseUrl } : {}),
          ...(this.options.apiProtocol ? { apiProtocol: this.options.apiProtocol } : {}),
          ...(this.options.modelMetadata ? { modelMetadata: this.options.modelMetadata } : {}),
          ...(this.options.apiKey ? { apiKey: this.options.apiKey } : {}),
        });
        this.modelRuntime = configured.runtime;
        this.resolvedModel = configured.model;
      }
    }

    const model =
      this.options.model ??
      this.resolvedModel ??
      this.modelRuntime.getModel(this.options.provider, this.options.modelId);
    if (!model) {
      throw new Error(
        `Model "${this.options.provider}/${this.options.modelId}" not found in ModelRuntime`,
      );
    }
    return { runtime: this.modelRuntime, model };
  }

  async run(
    request: CodingRunRequest,
    onEvent?: (event: RuntimeEvent) => void,
  ): Promise<CodingRunResult> {
    if (this.activeAttempt) {
      throw new Error(
        `PiCodingSession already running attempt "${this.activeAttempt.attemptId}"; single active attempt enforced`,
      );
    }

    // Register attempt & settled gate synchronously BEFORE the very first `await`!
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    const attemptState: ActiveAttemptState = {
      attemptId: request.attemptId,
      session: null,
      settledPromise,
      resolveSettled,
      aborted: Boolean(request.signal?.aborted),
    };
    this.activeAttempt = attemptState;
    this.settledPromises.set(request.attemptId, settledPromise);

    const onAbortSignal = () => {
      attemptState.aborted = true;
      if (attemptState.session) {
        void attemptState.session.abort();
      }
    };
    if (!attemptState.aborted) {
      request.signal?.addEventListener("abort", onAbortSignal, { once: true });
    }

    let session: AgentSession | null = null;
    let unsubscribe: (() => void) | null = null;
    let stagedSkills: Awaited<ReturnType<typeof stageCodingSkills>> = null;

    try {
      // Fast-path pre-aborted before init
      if (attemptState.aborted) {
        const snapshot = await this.exportSnapshot();
        return {
          attemptId: request.attemptId,
          disposition: "cancelled",
          settled: false,
          cancelled: true,
          finalText: "",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: this.options.provider,
          modelId: this.options.modelId,
          snapshot,
        };
      }

      const { runtime, model } = await this.ensureModelRuntime();
      const emit = (event: RuntimeEvent) => onEvent?.(event);

      const settingsManager = SettingsManager.inMemory({
        ...(this.options.isolatedText ? {
          // The workshop can wait silently for a complete script. Pi defaults to a 5 min HTTP idle timeout.
          httpIdleTimeoutMs: 0,
          // Host has already re-encoded these. A second resize can silently omit an attachment.
          images: { autoResize: false },
        } : {}),
        ...(this.options.retrySettings ? { retry: this.options.retrySettings } : {}),
      });

      stagedSkills = await stageCodingSkills(request.skills ?? this.options.skills ?? [], request.blockedMediaKinds, request.mediaPolicy);
      const systemPrompt = stagedSkills
        ? `${request.systemPrompt}\n\n${formatStagedSkillsReadHint(stagedSkills.root, "`read_file`")}`
        : request.systemPrompt;
      const resourceLoader = new IsolatedPressMakeResourceLoader(systemPrompt, stagedSkills?.files);
      await resourceLoader.reload();

      if (attemptState.aborted) {
        const snapshot = await this.exportSnapshot();
        return {
          attemptId: request.attemptId,
          disposition: "cancelled",
          settled: false,
          cancelled: true,
          finalText: "",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: this.options.provider,
          modelId: this.options.modelId,
          snapshot,
        };
      }

      const mode = request.mode ?? "execute";
      let proposedPlan: ExecutionPlanProposal | undefined;
      let requestedQuestionnaire: TurnQuestionnaire | undefined;

      const skillReadFiles = stagedSkills && new Map([...stagedSkills.files, ...stagedSkills.referenceFiles]);
      const stage1Tools =
        mode === "text" ? [] : createStage1WorkspaceTools(request.workspaceDir, skillReadFiles ?? undefined,
          { engineId: this.options.engineId, mediaPolicy: request.mediaPolicy });
      const filteredStage1Tools =
        mode === "plan"
          ? stage1Tools.filter((t) => READ_ONLY_TOOLS.has(t.name))
          : stage1Tools;

      const unifiedPiTools =
        mode !== "text" && (this.options.hostToolCallbacks || mode === "plan")
          ? createUnifiedPiHostTools({
              workspaceDir: request.workspaceDir,
              ops: createRestrictedWorkspaceOps(request.workspaceDir),
              mode,
              ...(this.options.engineId ? { engineId: this.options.engineId } : {}),
              ...(request.baseSourceRev ? { baseSourceRev: request.baseSourceRev } : {}),
              ...(request.baseRevision !== undefined ? { baseRevision: request.baseRevision } : {}),
              ...(request.baselineArtDirection !== undefined ? { baselineArtDirection: request.baselineArtDirection } : {}),
              ...(request.mediaPolicy ? { mediaPolicy: request.mediaPolicy } : {}),
              ...(request.blockedMediaKinds ? { blockedMediaKinds: request.blockedMediaKinds } : {}),
              userPrompt: request.userPrompt,
              ...(request.signal ? { signal: request.signal } : {}),
              mediaAsyncDefaults: true,
              mediaWaitBudgetMs: DEFAULT_AGENT_MEDIA_WAIT_BUDGET_MS,
              callbacks: {
                ...(this.options.hostToolCallbacks ?? {}),
                onQuestionnaire: (q) => {
                  requestedQuestionnaire = q;
                  this.options.hostToolCallbacks?.onQuestionnaire?.(q);
                  emit({
                    type: "questionnaire_requested",
                    attemptId: request.attemptId,
                    questionnaireId: q.questionnaireId,
                    questionCount: q.questions.length,
                    timestamp: new Date().toISOString(),
                  });
                },
                onPlanProposed: (p) => {
                  proposedPlan = p;
                  this.options.hostToolCallbacks?.onPlanProposed?.(p);
                  emit({
                    type: "plan_proposed",
                    attemptId: request.attemptId,
                    planId: p.planId,
                    title: p.title,
                    baseSourceRev: p.baseSourceRev,
                    timestamp: new Date().toISOString(),
                  });
                },
              },
            })
          : [];

      const existingNames = new Set(filteredStage1Tools.map((t) => t.name));
      const dedupedExtra =
        mode === "text"
          ? []
          : [...unifiedPiTools, ...(this.options.extraTools ?? [])].filter((t) => {
              if ((mode === "plan" && !READ_ONLY_TOOLS.has(t.name)) || existingNames.has(t.name)) return false;
              existingNames.add(t.name);
              return true;
            });
      const customTools = [...filteredStage1Tools, ...dedupedExtra];

      const resolvedThinking = this.options.thinkingLevel
        ? resolveEffectiveTurnEffort(this.options.thinkingLevel, {
            mode,
            ...(request.effortMode ? { effortMode: request.effortMode } : {}),
            stage: request.stageRouting?.stage,
            fallback: this.options.thinkingLevel,
          })
        : undefined;
      const effectiveThinkingLevel = resolvedThinking as ByokThinkingLevel | undefined;
      const created = await createAgentSession({
        cwd: request.workspaceDir,
        modelRuntime: runtime,
        model,
        ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
        noTools: "builtin",
        customTools,
        resourceLoader,
        sessionManager: this.sessionManager,
        settingsManager,
      });
      session = created.session;
      attemptState.session = session;
      this.activeSession = session;

      // Re-check abort right after async session creation before prompting
      if (attemptState.aborted) {
        const snapshot = await this.exportSnapshot();
        return {
          attemptId: request.attemptId,
          disposition: "cancelled",
          settled: false,
          cancelled: true,
          finalText: "",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          provider: this.options.provider,
          modelId: this.options.modelId,
          snapshot,
        };
      }

      const toolStartTimes = new Map<string, number>();
      let agentSettledFired = false;
      let agentSettledAborted = false;
      let lastPromptAssistantMessage: AssistantMessage | undefined;
      let resolveAgentSettled!: () => void;
      const agentSettledGate = new Promise<void>((resolve) => {
        resolveAgentSettled = resolve;
      });

      let streamedText = "";
      let thinkingChars = 0;
      let lastEmittedThinkingChars = 0;
      let thinkingBuffer = "";
      let lastThinkingPulseAt = 0;
      const baselineStats = session.getSessionStats();

      const extractToolTarget = (args: unknown): string | undefined => {
        if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
        const rec = args as Record<string, unknown>;
        for (const key of [
          "path",
          "file",
          "relPath",
          "outputPath",
          "targetPath",
          "inputPath",
          "slotId",
          "filename",
          "outPath",
          "query",
        ]) {
          const val = rec[key];
          if (typeof val === "string" && val.trim().length > 0) {
            return truncateSingleLine(redactSecrets(val.trim(), secretValues), 140);
          }
        }
        return undefined;
      };

      const secretValues = [this.options.apiKey];
      const deltaRedactor = this.options.isolatedText ? undefined : new StreamingSecretRedactor(secretValues);
      const waitTracker = new AgentWaitStateTracker({
        attemptId: request.attemptId,
        emit,
        ...(this.options.waitQuietMs !== undefined ? { quietMs: this.options.waitQuietMs } : {}),
        ...(this.options.waitExtendedMs !== undefined ? { extendedMs: this.options.waitExtendedMs } : {}),
      });
      const flushDeltaRedactor = (ts: string) => {
        const tail = deltaRedactor?.flush();
        if (tail) {
          streamedText += tail;
          emit({
            type: "assistant_delta",
            attemptId: request.attemptId,
            text: tail,
            timestamp: ts,
          });
        }
      };
      // Pi persists prompt() input and replays it on restore and compaction.
      // Keep authored text in Pi and project guidance onto this run's model
      // calls only. Match message identity, never markers in creator text.
      const projected = new WeakMap<object, (TextContent | ImageContent)[]>();
      let pending: { creator: string | null; prompt: string; withImages: boolean } | undefined;
      const previous = session.agent.transformContext;
      session.agent.transformContext = async (messages, signal) => {
        const next = messages.map(message => {
          if (message.role !== "user" || !Array.isArray(message.content)) return message;
          const content = projected.get(message);
          return content ? { ...message, content } : message;
        });
        return previous ? previous(next, signal) : next;
      };
      unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        const ts = new Date().toISOString();
        switch (event.type) {
          case "message_start": {
            const message = event.message;
            if (pending && message.role === "user" && Array.isArray(message.content)) {
              // Keep Pi's own image resize / omission notes on the wire.
              const first = message.content[0];
              const suffix = first?.type === "text" ? first.text.slice((pending.creator ?? HOST_STEP).length) : "";
              const images = message.content.filter(block => block.type === "image");
              const refs = pending.withImages ? matchReferences(references, promptImages, images) : [];
              const prompt = pending.withImages && images.length !== promptImages.length ? renderPrompt(refs) : pending.prompt;
              projected.set(message, [{ type: "text", text: prompt + suffix }, ...images]);
              // Pi stores this message after message_start. Stage and failed
              // check screenshots are only for the model calls above.
              const context = pending.creator === null ? null : [
                referenceCaption(refs, true),
                request.approvedQuestionnaire ?? answersBlock,
              ].filter(Boolean).join("\n\n");
              message.content = [{ type: "text", text: pending.creator ?? HOST_STEP }];
              if (context) message.content.push({ type: "text", text: context });
              if (pending.creator !== null) message.content.push(...refs.map(ref => images[ref.index]!));
              this.creatorContext.set(message, context);
              pending = undefined;
            }
            break;
          }
          case "message_update": {
            const ame = event.assistantMessageEvent;
            if (ame.type === "thinking_delta" && ame.delta) {
              waitTracker.noteProgress(toolStartTimes.size > 0 ? "tool" : "provider");
              thinkingChars += ame.delta.length;
              thinkingBuffer = `${thinkingBuffer}${ame.delta}`.slice(-1024);
              const now = Date.now();
              if (lastThinkingPulseAt === 0 || now - lastThinkingPulseAt >= 1_500) {
                lastThinkingPulseAt = now;
                lastEmittedThinkingChars = thinkingChars;
                const safeThinking = redactSecrets(thinkingBuffer, secretValues);
                const thinkingSnippet = tailThinkingSnippet(safeThinking, 280);
                emit({
                  type: "thinking_pulse",
                  attemptId: request.attemptId,
                  thinkingChars,
                  ...(thinkingSnippet ? { thinkingSnippet } : {}),
                  timestamp: ts,
                });
              }
            } else if (ame.type === "thinking_end" && thinkingChars > lastEmittedThinkingChars) {
              waitTracker.noteProgress(toolStartTimes.size > 0 ? "tool" : "provider");
              lastThinkingPulseAt = Date.now();
              lastEmittedThinkingChars = thinkingChars;
              const safeThinking = redactSecrets(thinkingBuffer, secretValues);
              const thinkingSnippet = tailThinkingSnippet(safeThinking, 280);
              emit({
                type: "thinking_pulse",
                attemptId: request.attemptId,
                thinkingChars,
                ...(thinkingSnippet ? { thinkingSnippet } : {}),
                timestamp: ts,
              });
            } else if (ame.type === "text_delta" && ame.delta) {
              waitTracker.noteProgress(toolStartTimes.size > 0 ? "tool" : "provider");
              const safeChunk = deltaRedactor?.push(ame.delta) ?? ame.delta;
              if (safeChunk) {
                streamedText += safeChunk;
                emit({
                  type: "assistant_delta",
                  attemptId: request.attemptId,
                  text: safeChunk,
                  timestamp: ts,
                });
              }
            }
            break;
          }
          case "tool_execution_start": {
            toolStartTimes.set(event.toolCallId, Date.now());
            waitTracker.noteProgress("tool");
            const target = extractToolTarget((event as { args?: unknown }).args);
            emit({
              type: "tool_started",
              attemptId: request.attemptId,
              callId: event.toolCallId,
              toolName: event.toolName,
              ...(target ? { target } : {}),
              timestamp: ts,
            });
            break;
          }
          case "tool_execution_end": {
            const startedAt = toolStartTimes.get(event.toolCallId) ?? Date.now();
            toolStartTimes.delete(event.toolCallId);
            waitTracker.noteProgress(toolStartTimes.size > 0 ? "tool" : "provider");
            const rawResultText = extractToolResultSummary(event.result);
            const summary = rawResultText
              ? truncateSingleLine(redactSecrets(rawResultText.slice(0, 600), secretValues), 200)
              : undefined;
            emit({
              type: "tool_finished",
              attemptId: request.attemptId,
              callId: event.toolCallId,
              toolName: event.toolName,
              ok: !event.isError,
              durationMs: Math.max(0, Date.now() - startedAt),
              ...(summary ? { summary } : {}),
              ...(event.isError
                ? { errorMessage: redactSecrets(extractErrorText(event.result), secretValues) }
                : {}),
              timestamp: ts,
            });
            break;
          }
          case "message_end": {
            const msg = (event as { message?: { role?: string } }).message;
            if (msg?.role === "assistant") {
              lastPromptAssistantMessage = msg as AssistantMessage;
            }
            break;
          }
          case "agent_settled": {
            waitTracker.dispose();
            flushDeltaRedactor(ts);
            agentSettledFired = true;
            agentSettledAborted = event.aborted;
            resolveAgentSettled();
            break;
          }
          default:
            break;
        }
      });

      let preflightDisposition: "started" | "handled" | "queued" | undefined;
      let runError: string | undefined;

      const promptImages: ImageContent[] = [];
      const userAttachments = (request.userAttachments ?? []).slice(
        0,
        request.stageRouting?.isolatedRefinement ? MAX_REFINEMENT_ORIGINALS : MAX_REFERENCE_IMAGE_ATTACHMENTS,
      );
      const references: CreatorReference[] = [];
      if (model.input?.includes("image")) {
        const stageImage =
          parseStageScreenshotImage(request.stageScreenshotDataUrl) ??
          (!this.options.isolatedText && request.stageScreenshotDataUrl
            ? parseStageScreenshotImage(downscalePngDataUrlForAi(request.stageScreenshotDataUrl, 1280))
            : null);
        if (stageImage) promptImages.push(stageImage);
        for (const att of userAttachments) {
          const compact = this.options.isolatedText ? att.dataUrl : downscalePngDataUrlForAi(att.dataUrl, 1280);
          const attImg = parseStageScreenshotImage(compact);
          if (attImg) {
            references.push({ name: att.name?.trim() || att.id, index: promptImages.length });
            promptImages.push(attImg);
          }
        }
        for (const failUrl of (request.repairFeedback?.screenshotDataUrls ?? []).slice(0, 4)) {
          const failImg =
            parseStageScreenshotImage(failUrl) ??
            (!this.options.isolatedText
              ? parseStageScreenshotImage(downscalePngDataUrlForAi(failUrl, 1280))
              : null);
          if (failImg) promptImages.push(failImg);
        }
      }

      if (this.options.isolatedText && (mode !== "text" || request.skills || this.options.initialSnapshot ||
          (userAttachments.length && (!this.options.modelMetadata?.supportsImages || promptImages.length !== userAttachments.length)))) {
        throw new Error("Unverified inline image or invalid isolated request");
      }
      const answersBlock = formatQuestionnaireAnswers(request.questionnaireAnswers, request.questionnaireQuestions);
      if (mode === "execute" && this.pendingCrossEngineHandoff) {
        // Keep prior-engine history available without folding it into the creator's next message.
        await session.sendCustomMessage({ customType: "pressmake-handoff", display: false,
          content: this.pendingCrossEngineHandoff, details: undefined });
        this.pendingCrossEngineHandoff = null;
      }
      const renderPrompt = (refs: CreatorReference[]) => [
        `${this.pendingCrossEngineHandoff ?? ""}${request.userPrompt}`,
        referenceCaption(refs, false, request.stageRouting?.isolatedRefinement),
        answersBlock,
        formatEditObservations(request),
      ]
        .filter(Boolean).join("\n\n");
      const effectivePrompt = renderPrompt(references);
      const promptAndWait = async (promptText: string, creator: string | null, images?: ImageContent[]) => {
        agentSettledFired = false;
        agentSettledAborted = false;
        lastPromptAssistantMessage = undefined;
        preflightDisposition = undefined;
        let resolveNextSettled!: () => void;
        const nextSettledGate = new Promise<void>((resolve) => {
          resolveNextSettled = resolve;
        });
        resolveAgentSettled = resolveNextSettled;
        pending = creator === promptText && !request.approvedQuestionnaire && (!images?.length || mode === "text")
          ? undefined : { creator, prompt: promptText, withImages: Boolean(images?.length) };
        await session!.prompt(creator ?? HOST_STEP, {
          expandPromptTemplates: false,
          ...(images?.length ? { images } : {}),
          preflightResult: (disposition) => {
            preflightDisposition = disposition;
          },
        });
        if (preflightDisposition === "started") {
          if (!agentSettledFired) {
            await Promise.race([nextSettledGate, session!.waitForIdle()]);
          }
          await session!.waitForIdle();
        } else {
          await session!.waitForIdle();
        }
      };

      try {
        waitTracker.start("provider");
        const creator = mode === "text" ? effectivePrompt :
          request.creatorMessage === undefined ? request.userPrompt : request.creatorMessage;
        await promptAndWait(effectivePrompt, creator, promptImages);
        this.pendingCrossEngineHandoff = null;

        // If the model hit maxTokens mid-write (`stopReason === "length"`), auto-continue up to 5 times
        // inside the same live session so unfinished files (e.g. `src/main.ts`) are never silently skipped!
        for (let cont = 0; !this.options.isolatedText && cont < MAX_PI_LENGTH_CONTINUATIONS; cont += 1) {
          if (attemptState.aborted || agentSettledAborted) break;
          const curLast = lastPromptAssistantMessage ?? findLastAssistantMessage(session.messages);
          if (curLast?.stopReason !== "length") break;
          await promptAndWait(
            "Your previous response was truncated at the output token limit before finishing. Do NOT rewrite already-completed files; inspect which files remain incomplete (especially src/main.ts and window.__PRESSMAKE__) and finish the remaining edits concisely in smaller modular writes.",
            null,
          );
        }
      } catch (err) {
        runError = redactSecrets(err instanceof Error ? err.message : String(err), secretValues);
      } finally {
        waitTracker.dispose();
        flushDeltaRedactor(new Date().toISOString());
      }

      const afterStats = session.getSessionStats();
      const lastAssistant = lastPromptAssistantMessage ?? findLastAssistantMessage(session.messages);
      if (!runError && lastAssistant?.stopReason === "error") {
        runError = redactSecrets(
          lastAssistant.errorMessage ?? "Assistant returned stopReason='error'",
          secretValues,
        );
      } else if (!runError && lastAssistant?.stopReason === "length") {
        runError =
          "模型单次输出达到最大 Token 上限被截断，未能完成全部文件写入；可适当调低「思考强度」或分步生成。";
      }

      const cancelled =
        attemptState.aborted ||
        agentSettledAborted ||
        lastAssistant?.stopReason === "aborted";

      // Started runs MUST observe authoritative `agent_settled` before reporting settled!
      if (!cancelled && !runError && preflightDisposition === "started" && !agentSettledFired) {
        runError = "Pi session prompt returned without observing authoritative agent_settled event";
      }

      const text = extractAssistantText(lastAssistant) || streamedText;
      const finalText = this.options.isolatedText ? text : redactSecrets(text, secretValues);
      const snapshot = await this.exportSnapshot();

      const disposition = cancelled
        ? "cancelled"
        : runError
          ? "failed"
          : preflightDisposition === "handled"
            ? "preflight_handled"
            : "settled";

      return {
        attemptId: request.attemptId,
        disposition,
        settled: disposition === "settled" || disposition === "preflight_handled",
        cancelled,
        finalText,
        inputTokens: Math.max(0, afterStats.tokens.input - baselineStats.tokens.input),
        outputTokens: Math.max(0, afterStats.tokens.output - baselineStats.tokens.output),
        costUsd: Math.max(0, afterStats.cost - baselineStats.cost),
        provider: this.options.provider,
        modelId: this.options.modelId,
        snapshot,
        ...(proposedPlan ? { plan: proposedPlan } : {}),
        ...(requestedQuestionnaire ? { questionnaire: requestedQuestionnaire } : {}),
        ...(runError ? { errorMessage: redactSecrets(runError, secretValues) } : {}),
      };
    } finally {
      request.signal?.removeEventListener("abort", onAbortSignal);
      unsubscribe?.();
      session?.dispose();
      if (this.activeSession === session) {
        this.activeSession = null;
      }
      if (this.activeAttempt === attemptState) {
        this.activeAttempt = null;
      }
      await stagedSkills?.cleanup();
      this.settledPromises.delete(request.attemptId);
      resolveSettled();
    }
  }

  async cancel(attemptId: string): Promise<void> {
    if (this.activeAttempt && this.activeAttempt.attemptId === attemptId) {
      this.activeAttempt.aborted = true;
      if (this.activeAttempt.session) {
        await this.activeAttempt.session.abort();
      }
    }
  }

  async awaitSettled(attemptId: string): Promise<void> {
    const p = this.settledPromises.get(attemptId);
    if (p) {
      await p;
    }
  }

  async exportSnapshot(): Promise<SessionSnapshot> {
    const header: SessionHeader = this.sessionManager.getHeader() ?? {
      type: "session",
      version: 3,
      id: this.sessionManager.getSessionId(),
      timestamp: new Date().toISOString(),
      cwd: this.sessionManager.getCwd(),
    };
    // Workshop output is private source. It has no resumable transcript to scrub or store.
    const history: PiHistoryEntry[] = this.options.isolatedText ? [] : this.sessionManager.getEntries();
    const entries = history.map((entry): PiHistoryEntry => {
      if (entry.type !== "message" || entry.message.role !== "user") return entry;
      const context = entry.pressmakeCreatorContext ?? this.creatorContext.get(entry.message);
      if (context === null) {
        // Preserve branch links and assistant turn boundaries without attributing
        // a repair or length continuation (or its screenshots) to the creator.
        const { id, parentId, timestamp } = entry;
        return { type: "custom_message", customType: "pressmake-automatic-step",
          id, parentId, timestamp, display: false, content: HOST_STEP };
      }
      const content = entry.message.content;
      if (!context || !Array.isArray(content) || content[1]?.type !== "text") return entry;
      return { ...entry, pressmakeCreatorContext: context,
        message: { ...entry.message, content: content.filter((_, index) => index !== 1) } };
    });
    const activeLeafId = this.options.isolatedText ? null : this.sessionManager.getLeafId();

    const rawSnap = PiSessionSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "pi-sdk",
      provider: this.options.provider,
      modelId: this.options.modelId,
      headerJson: JSON.stringify(header),
      entriesJson: JSON.stringify(entries),
      activeLeafId,
      savedAt: new Date().toISOString(),
    });
    return redactSessionSnapshot(rawSnap, [this.options.apiKey]);
  }

  async restore(snapshot: SessionSnapshot): Promise<void> {
    if (this.activeAttempt) {
      throw new Error(
        `Cannot restore PiCodingSession while attempt "${this.activeAttempt.attemptId}" is active`,
      );
    }
    this.activeSession?.dispose();
    this.activeSession = null;
    if (snapshot.adapterKind === "pi-sdk") {
      this.sessionManager = buildSessionManagerFromSnapshot(this.options.cwd, snapshot);
      this.pendingCrossEngineHandoff = null;
    } else {
      // Preserve transcript continuity when switching from Codex CLI / external CLI snapshot -> Pi SDK!
      this.sessionManager = SessionManager.inMemory(this.options.cwd);
      this.pendingCrossEngineHandoff = extractExternalHandoffPrefix(snapshot);
    }
  }
}

function extractExternalHandoffPrefix(snapshot?: SessionSnapshot): string | null {
  if (!snapshot || snapshot.adapterKind === "pi-sdk") {
    return null;
  }
  const entries = extractPortableTranscript(snapshot, { maxEntries: 8, maxEntryChars: 400 });
  const prefix = formatTranscriptHandoffPrefix(entries, {
    heading: "Recent verified project conversation summary from previous engine (for continuity):",
    maxTurns: 8,
    maxCharsPerTurn: 400,
  });
  return prefix || null;
}

export function buildSessionManagerFromSnapshot(
  cwd: string,
  rawSnapshot: SessionSnapshot,
): SessionManager {
  const snapshot = PiSessionSnapshotSchema.parse(rawSnapshot);
  const header = JSON.parse(snapshot.headerJson) as SessionHeader;
  const entries = JSON.parse(snapshot.entriesJson) as PiHistoryEntry[];
  for (const entry of entries) {
    const context = entry.pressmakeCreatorContext;
    if (entry.type === "message" && entry.message.role === "user" && Array.isArray(entry.message.content) &&
        typeof context === "string" && context) {
      entry.message.content.splice(1, 0, { type: "text", text: context });
    }
  }
  const fileEntries: FileEntry[] = [header, ...entries];

  const sm = SessionManager.inMemory(cwd, { id: header.id }, fileEntries);
  if (snapshot.activeLeafId !== null) {
    sm.branch(snapshot.activeLeafId);
  } else {
    sm.resetLeaf();
  }
  return sm;
}

function findLastAssistantMessage(messages: readonly unknown[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: string } | undefined;
    if (msg?.role === "assistant") {
      return msg as AssistantMessage;
    }
  }
  return undefined;
}

function extractAssistantText(msg: AssistantMessage | undefined): string {
  if (!msg || !Array.isArray(msg.content)) return "";
  return msg.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((b) => b.text)
    .join("");
}

function extractToolResultSummary(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object" && "content" in result) {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return content
        .map((c) =>
          c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : "",
        )
        .filter(Boolean)
        .join(" ");
    }
  }
  return "";
}

function extractErrorText(result: unknown): string {
  const text = extractToolResultSummary(result);
  return text || "Tool execution failed";
}
