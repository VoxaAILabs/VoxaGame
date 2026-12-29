import { WorkspaceSession, workspacePatch, type WorkspaceCursor } from "./workspace.js";
import type { CloudStudioTransport } from "./cloud-transport.js";
import type { Workspace, MessageMeta } from "@pressmake/cloud-contract";
import type {
  CloudOriginConfigInput,
  StudioPreviewOriginPolicy,
  ModelAdapterCapabilities,
  PlayMountConfig,
  StudioBuild,
  StudioForkResponse,
  StudioJob,
  StudioProject,
  StudioRevision,
} from "@pressmake/cloud-contract";
import { resolvePromptStart } from "@pressmake/protocol";
import {
  StudioProgressSchema, PreviewMomentSchema, samePreviewIdentity, type PreviewMoment,
  type StudioModelChoice,
  type StudioProgress,
  type StudioStart,
} from "@pressmake/protocol/studio";
type StudioJobStatus = StudioJob["status"];
import type { StudioTransport } from "../transport.js";
import type { RemixProvenanceInfo } from "./cloud-transport.js";
import {
  evaluatePairedComparison,
  type PairedActionComparisonState,
  type ReplayComparisonSide,
} from "./comparison.js";
import { DeviceDiagnosticController, type DiagnosticHookState } from "./device-diagnostics.js";
import { DEFAULT_STUDIO_MODEL_CHOICE, validateModelChoiceSelection, type StudioProvider } from "./model-policy.js";
import { extractOriginFromPreviewUrl } from "./origin-guard.js";
import { deriveInstantStudioTitle, sanitizeUserFacingText, validateEditableTitle } from "./title-and-sanitize.js";

export type StudioOriginKind = "blank" | "template" | "remix";
export type StageInteractionMode = "idle" | "playing" | "paused" | "comparing";
export type ProgressStreamMode = "idle" | "sse" | "reconnecting" | "snapshot_fallback";
export type RemixForkStatus = "none" | "ready" | "forking" | "forked" | "unavailable" | "failed";

export interface StudioRevisionRecord {
  readonly revision: number;
  readonly parentRevision: number | null;
  readonly jobId: string;
  readonly sourceManifestDigest?: string;
  readonly buildId?: string;
  readonly artifactDigest?: string;
  readonly summary: string;
  readonly createdAt: string;
}

export interface ActivePreviewState {
  readonly build: StudioBuild;
  readonly mount: PlayMountConfig;
  readonly url: string;
  readonly origin: string;
  readonly originKind: "desktop_local" | "cloud_private_preview";
  readonly expiresAt: string;
  readonly revision: number;
}

export interface PendingPreviewCandidate {
  readonly buildId: string;
  readonly revision: number;
  readonly readyAt: string;
  readonly reason: "user_playing";
}

export interface StudioChatMessage {
  readonly messageId?: number;
  readonly meta?: MessageMeta;
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly createdAt: string;
  readonly revision?: number;
  readonly jobId?: string;
}

export interface StudioTechnicalLogEntry {
  readonly id: string;
  readonly at: string;
  readonly jobId: string;
  readonly seq: number;
  readonly type: "snapshot" | "event" | "transport";
  readonly stage: string;
  readonly status: StudioJobStatus | "info" | "warning";
  readonly detail: string;
  readonly operationId?: string;
}

export interface ActiveJobState {
  readonly jobId: string;
  readonly commandId: string;
  readonly kind: StudioJob["kind"];
  readonly status: StudioJobStatus;
  readonly stage: string;
  readonly lastSeq: number;
  readonly streamMode: ProgressStreamMode;
  readonly revision?: number;
  readonly buildId?: string;
  readonly operationId?: string;
  readonly errorCode?: string;
  readonly startedAt: string;
  readonly updatedAt: string;
}

export interface StudioRuntimeNotice {
  readonly kind: "info" | "warning" | "error";
  readonly code: string;
  readonly message: string;
  readonly at: string;
}

export interface StudioRuntimeSnapshot {
  readonly workspace?: Workspace;
  readonly mode: StudioTransport["mode"];
  readonly projectId: string | null;
  readonly engine: "phaser-2d" | "three-3d";
  readonly title: string;
  readonly titleSource: "default" | "auto" | "manual";
  readonly originKind: StudioOriginKind | null;

  // Five distinct identity pointers: never collapsed into a single "latest" value.
  readonly originalRevision: number | null;
  readonly draftRevision: number | null;
  readonly bestRevisionId: number | null;
  readonly activePreviewBuildId: string | null;
  readonly publishedReleaseId: string | null;
  readonly publishedRevision: number | null;
  readonly publishedShareUrl: string | null;

  readonly revisions: Readonly<Record<number, StudioRevisionRecord>>;
  readonly activePreview: ActivePreviewState | null;
  readonly pendingPreview: PendingPreviewCandidate | null;
  readonly stageInteraction: StageInteractionMode;
  readonly userInputActive: boolean;
  readonly documentVisible: boolean;
  readonly diagnosticState: DiagnosticHookState;

  readonly modelChoice: StudioModelChoice;
  readonly activeJob: ActiveJobState | null;
  readonly usageByUnit: Readonly<Record<string, number>>;
  readonly messages: readonly StudioChatMessage[];
  readonly technicalLogs: readonly StudioTechnicalLogEntry[];
  readonly logsExpanded: boolean;

  readonly remixProvenance: RemixProvenanceInfo | null;
  readonly remixForkStatus: RemixForkStatus;
  readonly comparison: PairedActionComparisonState | null;
  readonly notice: StudioRuntimeNotice | null;
}

export interface StudioPublishInput {
  readonly projectId: string;
  readonly revision: number;
  readonly buildId: string | null;
  readonly title: string;
}

export interface StudioPublishResult {
  readonly releaseId: string;
  readonly shareUrl: string;
  readonly revision: number;
}

export interface StudioRuntimeOptions {
  readonly workspace?: boolean;
  readonly transport: StudioTransport;
  readonly initialEngine?: "phaser-2d" | "three-3d";
  readonly initialModelChoice?: StudioModelChoice;
  readonly adapters?: readonly ModelAdapterCapabilities[];
  readonly permittedProviders?: readonly StudioProvider[];
  readonly originConfig?: CloudOriginConfigInput;
  readonly previewPolicy?: StudioPreviewOriginPolicy;
  readonly fetchProgressSnapshot?: (jobId: string, signal: AbortSignal) => Promise<StudioProgress>;
  readonly onPublish?: (input: StudioPublishInput, signal: AbortSignal) => Promise<StudioPublishResult>;
  readonly now?: () => number;
  readonly generateId?: (prefix: string) => string;
  readonly reconnectDelayMs?: number;
  readonly maxReconnectAttempts?: number;
  readonly userInputGraceMs?: number;
}

const TERMINAL_STATUSES = new Set<StudioJobStatus>(["succeeded", "failed", "cancelled"]);
function pauseProgress(job: { status: StudioJobStatus; stage: string }): boolean {
  return (
    TERMINAL_STATUSES.has(job.status) ||
    (job.status === "waiting" && (job.stage === "pending_reconciliation" || job.stage === "waiting_decision"))
  );
}

function createDefaultIdGenerator(): (prefix: string) => string {
  let seq = 0;
  return (prefix: string) => {
    seq += 1;
    const rand =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
        : Math.random().toString(36).slice(2, 14);
    return `${prefix}_${seq}_${rand}`;
  };
}

function isCursorPrunedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as Record<string, unknown>;
  if (rec.status === 410 || rec.code === "CURSOR_PRUNED") return true;
  if (typeof rec.message === "string" && /pruned|expired.*cursor|410/i.test(rec.message)) return true;
  return false;
}

function resolveCloudEngineForPrompt(
  prompt: string,
  explicitEngine?: "phaser-2d" | "three-3d",
): "phaser-2d" | "three-3d" {
  if (explicitEngine) return explicitEngine;
  const decision = resolvePromptStart(prompt);
  return decision.engineId === "phaser-2d" ? "phaser-2d" : "three-3d";
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class StudioRuntimeController {
  readonly diagnostics: DeviceDiagnosticController;

  private state: StudioRuntimeSnapshot;
  private listeners = new Set<(snapshot: StudioRuntimeSnapshot) => void>();
  private readonly now: () => number;
  private readonly generateId: (prefix: string) => string;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly userInputGraceMs: number;
  private lastUserInputAtMs = -Infinity;
  private stream: { controller: AbortController; signal: AbortSignal } | undefined;
  private foreground = new AbortController();
  private foregroundRead: Promise<void> | undefined;
  private readonly visibilityDocument = typeof document === "undefined" ? undefined : document;
  private readonly onVisibility = () => this.setDocumentVisible(this.visibilityDocument?.visibilityState !== "hidden");
  private streamGeneration = 0;
  private previewTargetGeneration = 0;
  private previewRequestGeneration = 0;
  private remixCommandId: string | null = null;
  private remixForkPromise: Promise<StudioForkResponse> | null = null;
  private seenUsageKeys = new Set<string>();
  private disposed = false;
  readonly session?: WorkspaceSession;

  async hydrate(projectId: string, cursors: WorkspaceCursor = {}, guard?: AbortSignal) {
    const session = this.session;
    if (!session || this.disposed || (this.state.projectId && this.state.projectId !== projectId)) return;
    const owner = session.transport.ownerSignal;
    const sessionSignal = owner ? AbortSignal.any([session.signal, owner]) : session.signal;
    const readSignal = guard ? AbortSignal.any([sessionSignal, guard]) : sessionSignal;
    if (readSignal.aborted) return;
    const page = await session.loadWorkspace(projectId, cursors, readSignal);
    if (!page || this.disposed || readSignal.aborted) return;
    const priorRef = this.state.workspace?.preview;
    const ref = page.preview;
    const targetChanged = priorRef?.buildId !== ref?.buildId ||
      priorRef?.revision !== ref?.revision || priorRef?.artifactDigest !== ref?.artifactDigest;
    // Returning to the already mounted build can supersede a request without issuing another one.
    if (targetChanged) this.invalidatePreviewRequest();
    const current = this.state.activeJob;
    const writer = page.activeJob;
    const resume =
      writer &&
      (current?.jobId !== writer.jobId ||
        writer.lastSeq > current.lastSeq ||
        current.status !== writer.status ||
        current.stage !== writer.stage ||
        (current.streamMode === "idle" && (writer.status !== "waiting" ||
          (writer.stage === "pending_reconciliation" && !this.stream))));
    if (!writer && current) this.stopProgressStream();
    this.update({
      ...workspacePatch(page, this.state),
      ...(!writer ? { activeJob: null } : {}),
      ...(targetChanged ? { pendingPreview: null } : {}),
    });
    if (resume && writer) {
      const lastSeq = current?.jobId === writer.jobId ? Math.max(current.lastSeq, writer.lastSeq) : writer.lastSeq;
      void this.attachToJob({ ...writer, lastSeq, projectId, commandId: writer.jobId }).catch(() => {
        if (!sessionSignal.aborted && !guard?.aborted && this.state.activeJob?.jobId === writer.jobId)
          this.setNotice("warning", "STREAM_FAILED", "Reconnect to continue.");
      });
    }
    const live = this.state.activePreview;
    if (
      live &&
      (!ref || (ref.buildId === live.build.buildId && ref.artifactDigest !== live.build.artifactDigest))
    ) {
      this.update({ activePreview: null, activePreviewBuildId: null, pendingPreview: null });
      this.diagnostics.disarm("preview_unavailable");
      const { mountId, generation } = live.mount.identity;
      void session.transport.revoke(mountId, generation).catch(() => {});
      return;
    }
    if (
      ref &&
      (!live ||
        Date.parse(live.expiresAt) <= this.now() ||
        (targetChanged && live.build.buildId !== ref.buildId))
    ) {
      // A settled workspace ends its polling guard. The session still owns the grant.
      // A failed grant must not turn a successful read into a retry of the preview POST.
      try {
        await this.mountOrQueuePreview(ref.buildId, ref.revision, sessionSignal);
      } catch (error) {
        if (!guard) throw error;
        if (!sessionSignal.aborted && !this.stopOnAccessLoss(error))
          this.setNotice("error", "WORKSPACE_FAILED", "Workspace unavailable");
      }
    }
  }

  private stopOnAccessLoss(error: unknown): boolean {
    if (this.state.mode !== "cloud" || ![401, 403, 404].includes((error as { status?: number })?.status ?? 0))
      return false;
    this.stopProgressStream();
    this.setNotice("error", "ACCESS_LOST", "Workspace unavailable");
    return true;
  }

  async refreshWorkspace(guard?: AbortSignal) {
    // The workbench also requests a refresh in its visibilitychange handler.
    if (!guard && this.foregroundRead) {
      const read = this.foregroundRead;
      this.foregroundRead = undefined;
      return read;
    }
    if (!this.session || !this.state.projectId || this.disposed || guard?.aborted) return;
    try {
      await this.hydrate(this.state.projectId, {}, guard);
    } catch (error) {
      if (this.disposed || guard?.aborted || this.stopOnAccessLoss(error)) return;
      this.setNotice("error", "WORKSPACE_FAILED", "Workspace unavailable");
    }
  }

  async saveTitle(title: string, version: number) {
    const session = this.session;
    if (!session) return this.renameTitle(title);
    const next = await session.renameProject(title, version);
    if (next && session.current)
      this.update({ title: next.title, titleSource: "manual", workspace: session.current });
    return next;
  }

  constructor(private readonly options: StudioRuntimeOptions) {
    if (options.workspace && options.transport.mode === "cloud" && "loadWorkspace" in options.transport) {
      this.session = new WorkspaceSession(options.transport as CloudStudioTransport);
    }
    this.now = options.now ?? (() => Date.now());
    this.generateId = options.generateId ?? createDefaultIdGenerator();
    this.reconnectDelayMs = Math.max(0, options.reconnectDelayMs ?? 120);
    this.maxReconnectAttempts = Math.max(1, options.maxReconnectAttempts ?? 3);
    this.userInputGraceMs = Math.max(0, options.userInputGraceMs ?? 1500);

    this.diagnostics = new DeviceDiagnosticController({
      transport: options.transport,
      ...(options.originConfig ? { originConfig: options.originConfig } : {}),
      ...(options.previewPolicy ? { previewPolicy: options.previewPolicy } : {}),
      now: this.now,
      userInputCooldownMs: this.userInputGraceMs,
      onStateChange: (diagnosticState) => {
        if (!this.disposed) {
          this.update({ diagnosticState });
        }
      },
    });

    this.state = {
      mode: options.transport.mode,
      projectId: null,
      engine: options.initialEngine ?? "phaser-2d",
      title: "Untitled Game",
      titleSource: "default",
      originKind: null,
      originalRevision: null,
      draftRevision: null,
      bestRevisionId: null,
      activePreviewBuildId: null,
      publishedReleaseId: null,
      publishedRevision: null,
      publishedShareUrl: null,
      revisions: {},
      activePreview: null,
      pendingPreview: null,
      stageInteraction: "idle",
      userInputActive: false,
      documentVisible: true,
      diagnosticState: this.diagnostics.getState(),
      modelChoice: options.initialModelChoice ?? DEFAULT_STUDIO_MODEL_CHOICE,
      activeJob: null,
      usageByUnit: {},
      messages: [],
      technicalLogs: [],
      logsExpanded: false,
      remixProvenance: null,
      remixForkStatus: "none",
      comparison: null,
      notice: null,
    };
    if (options.transport.mode === "cloud" && this.visibilityDocument) {
      this.visibilityDocument.addEventListener?.("visibilitychange", this.onVisibility);
      if (this.visibilityDocument.visibilityState === "hidden") this.setDocumentVisible(false);
    }
  }

  getSnapshot(): StudioRuntimeSnapshot {
    return this.state;
  }

  subscribe(listener: (snapshot: StudioRuntimeSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  private update(patch: Partial<StudioRuntimeSnapshot>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private appendMessage(
    role: StudioChatMessage["role"],
    rawText: string,
    extra?: { revision?: number; jobId?: string },
  ): void {
    if (this.session) return;
    const text = role === "user" ? rawText.trim() : sanitizeUserFacingText(rawText);
    if (!text) return;
    const entry: StudioChatMessage = {
      id: this.generateId("msg"),
      role,
      text,
      createdAt: this.isoNow(),
      ...(extra?.revision !== undefined ? { revision: extra.revision } : {}),
      ...(extra?.jobId !== undefined ? { jobId: extra.jobId } : {}),
    };
    this.update({ messages: [...this.state.messages, entry] });
  }

  private appendTechnicalLog(entry: Omit<StudioTechnicalLogEntry, "id">): void {
    const next: StudioTechnicalLogEntry = {
      id: this.generateId("log"),
      ...entry,
    };
    const logs = [...this.state.technicalLogs, next].slice(-250);
    this.update({ technicalLogs: logs });
  }

  private setNotice(kind: StudioRuntimeNotice["kind"], code: string, rawMessage: string): void {
    this.update({
      notice: {
        kind,
        code,
        message: sanitizeUserFacingText(rawMessage),
        at: this.isoNow(),
      },
    });
  }

  clearNotice(): void {
    if (this.state.notice) this.update({ notice: null });
  }

  setTechnicalLogsExpanded(expanded: boolean): void {
    if (this.state.logsExpanded === expanded) return;
    this.update({ logsExpanded: expanded });
  }

  toggleTechnicalLogs(): void {
    this.setTechnicalLogsExpanded(!this.state.logsExpanded);
  }

  renameTitle(
    rawTitle: string,
  ): { readonly ok: true; readonly title: string } | { readonly ok: false; readonly code: string } {
    const checked = validateEditableTitle(rawTitle);
    if (!checked.ok) {
      return { ok: false, code: checked.code };
    }
    this.update({ title: checked.title, titleSource: "manual" });
    return { ok: true, title: checked.title };
  }

  checkModelChoice(choice: StudioModelChoice) {
    return validateModelChoiceSelection(choice, {
      ...(this.options.adapters ? { adapters: this.options.adapters } : {}),
      ...(this.options.permittedProviders ? { permittedProviders: this.options.permittedProviders } : {}),
      requireCloudChannel: this.state.mode === "cloud",
    });
  }

  setModelChoice(
    choice: StudioModelChoice,
  ): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string } {
    const check = this.checkModelChoice(choice);
    if (!check.ok) {
      this.setNotice("warning", check.code, check.reason);
      return { ok: false, code: check.code, reason: check.reason };
    }
    this.update({ modelChoice: check.choice, notice: null });
    return { ok: true };
  }

  isUserActivelyPlaying(): boolean {
    if (this.state.stageInteraction === "playing") return true;
    return this.now() - this.lastUserInputAtMs < this.userInputGraceMs;
  }

  setStageInteraction(mode: StageInteractionMode): void {
    const userInputActive = mode === "playing" || this.now() - this.lastUserInputAtMs < this.userInputGraceMs;
    if (mode === "playing") {
      this.diagnostics.notifyUserInput();
    } else if (mode === "idle" || mode === "paused") {
      this.diagnostics.resumeIfIdle();
    }
    this.update({
      stageInteraction: mode,
      userInputActive,
      diagnosticState: this.diagnostics.getState(),
    });
  }

  notifyUserInput(): void {
    this.lastUserInputAtMs = this.now();
    this.diagnostics.notifyUserInput();
    this.update({
      userInputActive: true,
      stageInteraction: this.state.activePreview ? "playing" : this.state.stageInteraction,
      diagnosticState: this.diagnostics.getState(),
    });
  }

  setDocumentVisible(visible: boolean): void {
    if (this.disposed || visible === this.state.documentVisible) return;
    this.diagnostics.setForeground(visible);
    this.update({
      documentVisible: visible,
      diagnosticState: this.diagnostics.getState(),
    });
    if (this.state.mode !== "cloud") return;
    if (!visible) {
      this.foreground.abort();
      this.foregroundRead = undefined;
      return;
    }
    this.foreground = new AbortController();
    const active = this.state.activeJob;
    if (!active || !this.stream || this.stream.signal.aborted || TERMINAL_STATUSES.has(active.status)) return;
    const signal = AbortSignal.any([this.stream.signal, this.foreground.signal]);
    const read = this.resumeProgress(signal);
    this.foregroundRead = read;
    void read.finally(() => {
      if (this.foregroundRead === read) this.foregroundRead = undefined;
    });
  }

  // Reconcile once before resuming. A different writer, a changed stage or a
  // settled workspace takes ownership in hydrate() and aborts this generation.
  private async resumeProgress(signal: AbortSignal, backoff = 0): Promise<void> {
    if (backoff) await delay(backoff, signal);
    const projectId = this.state.projectId;
    const job = this.state.activeJob;
    if (signal.aborted || !projectId || !job) return;
    try {
      if (this.session) await this.hydrate(projectId, {}, signal);
      else if (!(await this.recoverViaHttpSnapshot(job.jobId, projectId, signal))) return;
    } catch (error) {
      if (signal.aborted || this.stopOnAccessLoss(error)) return;
      // Retry only the read. The caller (including cancel) can finish immediately.
      void this.resumeProgress(signal, Math.min(backoff ? backoff * 2 : 1000, 4000));
      return;
    }
    const current = this.state.activeJob;
    if (signal.aborted || !current || current.jobId !== job.jobId) return;
    if (pauseProgress(current)) {
      if (current.streamMode !== "idle") this.update({ activeJob: { ...current, streamMode: "idle" } });
      this.watchSettlement(signal);
      return;
    }
    this.update({ activeJob: { ...current, streamMode: "sse" } });
    void this.consumeJobProgressLoop(job.jobId, projectId, this.streamGeneration, signal);
  }

  private watchSettlement(signal: AbortSignal) {
    const job = this.state.activeJob;
    if (!this.session || signal.aborted || job?.status !== "waiting" || job.stage !== "pending_reconciliation") return;
    // A parked job has no live event stream. Read only, with one request in
    // flight and a capped backoff. Hydration owns the transition back to SSE.
    void (async () => {
      for (let ms = 2000; !signal.aborted; ms = Math.min(ms * 2, 30000)) {
        await delay(ms, signal);
        if (signal.aborted) return;
        await this.refreshWorkspace(signal);
      }
    })();
  }

  private assertModelChoiceValid(override?: StudioModelChoice): StudioModelChoice {
    const choice = override ?? this.state.modelChoice;
    const checked = this.checkModelChoice(choice);
    if (!checked.ok) {
      this.setNotice("error", checked.code, checked.reason);
      throw new Error(checked.reason);
    }
    return checked.choice;
  }

  /**
   * Entrypoint 1: Instant one-sentence creation.
   * Immediately sets local editable title with zero blocking wait, then dispatches `transport.start`.
   */
  async startBlank(params: {
    readonly prompt: string;
    readonly engine?: "phaser-2d" | "three-3d";
    readonly constraints?: readonly string[];
    readonly modelChoice?: StudioModelChoice;
    readonly commandId?: string;
    readonly signal?: AbortSignal;
  }): Promise<StudioJob> {
    const trimmedPrompt = params.prompt.trim();
    if (!trimmedPrompt) {
      throw new Error("Prompt is required for one-sentence blank creation");
    }
    const modelChoice = this.assertModelChoiceValid(params.modelChoice);
    const engine = resolveCloudEngineForPrompt(trimmedPrompt, params.engine);
    const commandId = params.commandId ?? this.generateId("cmd");

    // Immediate local title derivation: zero blocking homepage wait.
    const nextTitle =
      this.state.titleSource === "manual" ? this.state.title : deriveInstantStudioTitle(trimmedPrompt);

    this.update({
      engine,
      originKind: "blank",
      title: nextTitle,
      titleSource: this.state.titleSource === "manual" ? "manual" : "auto",
      modelChoice,
      remixProvenance: null,
      remixForkStatus: "none",
      notice: null,
    });
    this.appendMessage("user", trimmedPrompt);

    const payload: StudioStart = {
      kind: "blank",
      commandId,
      engine,
      prompt: trimmedPrompt,
      constraints: [...(params.constraints ?? [])],
      modelChoice,
    };
    return this.executeStartCommand(payload, params.signal);
  }

  /**
   * Entrypoint 2: Official template start.
   */
  async startTemplate(params: {
    readonly templateId: string;
    readonly templateVersion: string;
    readonly title?: string;
    readonly engine?: "phaser-2d" | "three-3d";
    readonly prompt?: string;
    readonly constraints?: readonly string[];
    readonly modelChoice?: StudioModelChoice;
    readonly commandId?: string;
    readonly signal?: AbortSignal;
  }): Promise<StudioJob> {
    const modelChoice = this.assertModelChoiceValid(params.modelChoice);
    const commandId = params.commandId ?? this.generateId("cmd");
    const prompt = (params.prompt ?? "").trim();
    const title =
      this.state.titleSource === "manual" ? this.state.title : params.title?.trim() || params.templateId;

    this.update({
      ...(params.engine ? { engine: params.engine } : {}),
      originKind: "template",
      title,
      titleSource: this.state.titleSource === "manual" ? "manual" : "auto",
      modelChoice,
      remixProvenance: null,
      remixForkStatus: "none",
      notice: null,
    });
    if (prompt) {
      this.appendMessage("user", prompt);
    }

    const payload: StudioStart = {
      kind: "template",
      commandId,
      templateId: params.templateId,
      templateVersion: params.templateVersion,
      prompt,
      constraints: [...(params.constraints ?? [])],
      modelChoice,
    };
    return this.executeStartCommand(payload, params.signal);
  }

  /**
   * Entrypoint 3 (Phase A — GET /create?remix=<releaseId>):
   * Strictly read-only provenance display with ZERO side effects, ZERO fork POST, ZERO charges.
   */
  prepareRemix(provenance: RemixProvenanceInfo): void {
    const canFork = provenance.allowed && provenance.editableSnapshot;
    const sameTarget =
      this.state.remixProvenance?.releaseId === provenance.releaseId &&
      this.state.remixProvenance?.expectedManifestDigest === provenance.expectedManifestDigest;

    if (!sameTarget) {
      this.remixCommandId = this.generateId("fork");
      this.remixForkPromise = null;
    }

    const derivedTitle = this.state.titleSource === "manual" ? this.state.title : `${provenance.title} (Remix)`;

    this.update({
      originKind: "remix",
      engine: provenance.engine,
      title: derivedTitle,
      titleSource: this.state.titleSource === "manual" ? "manual" : "auto",
      remixProvenance: provenance,
      remixForkStatus: canFork ? "ready" : "unavailable",
      notice: canFork
        ? null
        : {
            kind: "warning",
            code: "REMIX_REVOKED",
            message: "This release does not provide an editable remix snapshot.",
            at: this.isoNow(),
          },
    });
  }

  /**
   * Entrypoint 3 (Phase B — Explicit Click POST /api/v1/studio/forks):
   * Idempotently executes `transport.fork(...)` once per remix intent and loads the original revision.
   */
  async confirmRemixFork(opts?: {
    readonly commandId?: string;
    readonly signal?: AbortSignal;
    readonly initialBuildId?: string;
  }): Promise<StudioForkResponse> {
    const provenance = this.state.remixProvenance;
    if (!provenance) {
      throw new Error("No remix provenance prepared");
    }
    if (!provenance.allowed || !provenance.editableSnapshot) {
      this.update({ remixForkStatus: "unavailable" });
      throw new Error("Remix is not enabled for this release");
    }
    if (this.remixForkPromise) {
      return this.remixForkPromise;
    }
    if (this.state.remixForkStatus === "forked" && this.state.projectId) {
      return {
        projectId: this.state.projectId,
        revision: 1,
        sourceReleaseId: provenance.releaseId,
        sourceManifestDigest: provenance.expectedManifestDigest,
      };
    }

    const commandId = opts?.commandId ?? this.remixCommandId ?? this.generateId("fork");
    this.remixCommandId = commandId;
    this.update({ remixForkStatus: "forking", notice: null });

    const controller = new AbortController();
    const signal = opts?.signal ?? this.session?.signal ?? controller.signal;

    const run = (async (): Promise<StudioForkResponse> => {
      try {
        const forked = await this.options.transport.fork(
          {
            commandId,
            releaseId: provenance.releaseId,
            expectedManifestDigest: provenance.expectedManifestDigest,
          },
          signal,
        );

        if (this.session) {
          this.update({ projectId: forked.projectId, originKind: "remix", remixForkStatus: "forked" });
          await this.refreshWorkspace();
          return forked;
        }
        const nowIso = this.isoNow();
        let revisionMeta: StudioRevision | null = null;
        try {
          const [project, rev] = await Promise.all([
            this.options.transport.project(forked.projectId, signal).catch(() => null),
            this.options.transport.revision(forked.projectId, forked.revision, signal).catch(() => null),
          ]);
          revisionMeta = rev;
          if (project) {
            this.syncProjectPointers(project);
          }
        } catch {
          // Fork succeeded; optional metadata fetch can recover later.
        }

        const revRecord: StudioRevisionRecord = {
          revision: forked.revision,
          parentRevision: revisionMeta?.parentRevision ?? null,
          jobId: revisionMeta?.jobId ?? commandId,
          sourceManifestDigest: forked.sourceManifestDigest,
          ...(opts?.initialBuildId ? { buildId: opts.initialBuildId } : {}),
          summary: `Playable copy forked from ${provenance.title}.`,
          createdAt: revisionMeta?.createdAt ?? nowIso,
        };

        this.update({
          projectId: forked.projectId,
          originKind: "remix",
          originalRevision: forked.revision,
          draftRevision: forked.revision,
          bestRevisionId: forked.revision,
          remixForkStatus: "forked",
          revisions: { ...this.state.revisions, [forked.revision]: revRecord },
        });

        this.appendMessage(
          "assistant",
          `Ready to customize your copy of ${provenance.title}. Try the starter prompt or describe any code or gameplay change.`,
          { revision: forked.revision },
        );

        if (opts?.initialBuildId) {
          await this.mountOrQueuePreview(opts.initialBuildId, forked.revision, signal);
        } else if (revisionMeta && this.options.transport.job) {
          const job = await this.options.transport.job(revisionMeta.jobId, signal);
          if (!this.disposed && job.projectId === forked.projectId) await this.attachToJob(job);
        }

        return forked;
      } catch (error) {
        this.remixForkPromise = null;
        this.update({ remixForkStatus: "failed" });
        this.setNotice(
          "error",
          "REMIX_FORK_FAILED",
          error instanceof Error ? error.message : "Could not fork release.",
        );
        throw error;
      }
    })();

    this.remixForkPromise = run;
    return run;
  }

  /**
   * Direct remix start via `StudioStart` (`kind: "remix"`).
   */
  async startRemix(params: {
    readonly releaseId: string;
    readonly expectedManifestDigest: string;
    readonly prompt?: string;
    readonly constraints?: readonly string[];
    readonly modelChoice?: StudioModelChoice;
    readonly commandId?: string;
    readonly signal?: AbortSignal;
  }): Promise<StudioJob> {
    const modelChoice = this.assertModelChoiceValid(params.modelChoice);
    const commandId = params.commandId ?? this.generateId("cmd");
    const prompt = (params.prompt ?? "").trim();
    this.update({ originKind: "remix", modelChoice, notice: null });
    if (prompt) this.appendMessage("user", prompt);

    const payload: StudioStart = {
      kind: "remix",
      commandId,
      releaseId: params.releaseId,
      expectedManifestDigest: params.expectedManifestDigest,
      prompt,
      constraints: [...(params.constraints ?? [])],
      modelChoice,
    };
    return this.executeStartCommand(payload, params.signal);
  }

  /**
   * Free-code or gameplay prompt edit from message #1 onward on any created/forked project.
   */
  async submitPrompt(
    prompt: string,
    opts?: {
      readonly modelChoice?: StudioModelChoice;
      readonly commandId?: string;
      readonly baseRevision?: number;
      readonly moment?: PreviewMoment;
      readonly signal?: AbortSignal;
    },
  ): Promise<StudioJob> {
    const trimmed = prompt.trim();
    if (!trimmed) {
      throw new Error("Prompt cannot be empty");
    }
    if (opts?.moment) {
      const live = this.state.activePreview;
      const {revision, identity} = PreviewMomentSchema.parse(opts.moment);
      if (!this.session || !live || live.originKind !== "cloud_private_preview" ||
          live.build.projectId !== this.state.projectId || revision !== this.state.draftRevision ||
          revision !== live.revision || revision !== (opts.baseRevision ?? revision) ||
          Date.parse(live.expiresAt) <= this.now() || !("buildId" in live.mount.identity) ||
          !samePreviewIdentity(identity, live.mount.identity)) throw new Error("Preview changed");
    }
    if (!this.state.projectId) {
      return this.startBlank({
        prompt: trimmed,
        engine: this.state.engine,
        ...(opts?.modelChoice ? { modelChoice: opts.modelChoice } : {}),
        ...(opts?.commandId ? { commandId: opts.commandId } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
    }

    const modelChoice = this.assertModelChoiceValid(opts?.modelChoice);
    const commandId = opts?.commandId ?? this.generateId("edit");
    const baseRevision = opts?.baseRevision ?? this.state.draftRevision ?? this.state.bestRevisionId ?? 1;

    this.update({ modelChoice, notice: null });
    this.appendMessage("user", trimmed);

    const controller = new AbortController();
    const job = await this.options.transport.edit(
      {
        commandId,
        projectId: this.state.projectId,
        baseRevision,
        change: { kind: "prompt", prompt: trimmed, modelChoice, ...(opts?.moment ? {moment: opts.moment} : {}) },
      },
      opts?.signal ?? this.session?.signal ?? controller.signal,
    );

    if (this.session) await this.refreshWorkspace();
    else await this.attachToJob(job);
    return job;
  }

  private async executeStartCommand(input: StudioStart, signal?: AbortSignal): Promise<StudioJob> {
    const controller = new AbortController();
    const job = await this.options.transport.start(input, signal ?? this.session?.signal ?? controller.signal);
    this.update({ projectId: job.projectId, ...(input.kind === "remix" ? { remixForkStatus: "forked" } : {}) });
    if (this.session) await this.refreshWorkspace();
    else await this.attachToJob(job);
    return job;
  }

  async recoverCommand(projectId: string, remix = false): Promise<void> {
    if (!this.session || this.disposed || (this.state.projectId && this.state.projectId !== projectId)) return;
    this.update({ projectId, ...(remix ? { originKind: "remix", remixForkStatus: "forked" } : {}), notice: null });
    await this.refreshWorkspace();
  }

  /**
   * Attaches to a job's SSE progress stream with monotonic `seq` tracking,
   * automatic reconnect on drop, and HTTP snapshot fallback on cursor prune or stream failure.
   */
  async attachToJob(
    job: Pick<StudioJob, "jobId" | "projectId" | "commandId" | "kind" | "stage" | "lastSeq" | "status">,
  ): Promise<void> {
    if (this.disposed || (this.session && job.projectId !== this.state.projectId)) return;
    const signal = AbortSignal.any([this.beginProgress(), this.foreground.signal]);
    const nowIso = this.isoNow();
    const myGen = this.streamGeneration;

    this.update({
      projectId: job.projectId,
      activeJob: {
        jobId: job.jobId,
        commandId: job.commandId,
        kind: job.kind,
        status: job.status,
        stage: job.stage,
        lastSeq: job.lastSeq,
        streamMode: pauseProgress(job) ? "idle" : "sse",
        startedAt: nowIso,
        updatedAt: nowIso,
      },
    });

    if (TERMINAL_STATUSES.has(job.status)) {
      if (this.options.transport.job) {
        await this.recoverViaHttpSnapshot(job.jobId, job.projectId, signal);
      } else {
        await this.reconcileProjectAfterTerminal(job.projectId, job.jobId, job.status, signal);
      }
      return;
    }

    if (pauseProgress(job)) {
      this.watchSettlement(signal);
      this.appendTechnicalLog({
        at: nowIso,
        jobId: job.jobId,
        seq: job.lastSeq,
        type: "snapshot",
        stage: job.stage,
        status: job.status,
        detail: `snapshot:${job.stage} (${job.status})`,
      });
      return;
    }
    await this.consumeJobProgressLoop(job.jobId, job.projectId, myGen, signal);
  }

  /**
   * Explicitly disconnects the SSE listener without cancelling the server job.
   */
  disconnectProgressStream(): void {
    this.stopProgressStream();
    if (this.state.activeJob && !TERMINAL_STATUSES.has(this.state.activeJob.status)) {
      this.update({
        activeJob: { ...this.state.activeJob, streamMode: "idle" },
      });
    }
  }

  private beginProgress(): AbortSignal {
    this.stopProgressStream();
    const controller = new AbortController();
    const signals = [controller.signal];
    if (this.session) signals.push(this.session.signal);
    const owner = (this.options.transport as CloudStudioTransport).ownerSignal;
    if (owner) signals.push(owner);
    const signal = AbortSignal.any(signals);
    this.stream = { controller, signal };
    return signal;
  }

  private stopProgressStream(): void {
    this.streamGeneration += 1;
    this.stream?.controller.abort();
    this.stream = undefined;
    this.foregroundRead = undefined;
  }

  /**
   * Explicit cancellation command (always decoupled from stream close).
   */
  async cancelActiveJob(): Promise<void> {
    const active = this.state.activeJob;
    if (!active || TERMINAL_STATUSES.has(active.status)) return;
    const cancelCommandId = this.generateId("cancel");
    this.stopProgressStream();
    const generation = this.streamGeneration;
    const session = this.session?.signal;
    const owner = this.session?.transport.ownerSignal;
    const stale = () => generation !== this.streamGeneration || session?.aborted || owner?.aborted;
    try {
      await this.options.transport.cancel(active.jobId, cancelCommandId);
    } catch (error) {
      if (stale()) return;
      if (this.session && !this.stopOnAccessLoss(error)) {
        const signal = AbortSignal.any([this.beginProgress(), this.foreground.signal]);
        this.update({ activeJob: { ...active, streamMode: "reconnecting" } });
        await this.resumeProgress(signal);
      }
      throw error;
    }
    if (stale()) return;
    const at = this.isoNow();
    this.update({
      activeJob: {
        ...active,
        status: "cancelled",
        stage: "cancelled",
        streamMode: "idle",
        updatedAt: at,
      },
    });
    this.appendTechnicalLog({
      at,
      jobId: active.jobId,
      seq: active.lastSeq,
      type: "transport",
      stage: "cancelled",
      status: "cancelled",
      detail: `Explicit cancel command ${cancelCommandId} acknowledged`,
    });
    if (this.session) await this.refreshWorkspace();
    this.appendMessage("system", "Generation cancelled. Your last playable version remains ready.", {
      jobId: active.jobId,
    });
  }

  private async consumeJobProgressLoop(
    jobId: string,
    projectId: string,
    myGen: number,
    signal: AbortSignal,
  ): Promise<void> {
    let reconnectAttempt = 0;

    while (!signal.aborted && myGen === this.streamGeneration && !this.disposed) {
      const currentJob = this.state.activeJob;
      if (!currentJob || currentJob.jobId !== jobId || pauseProgress(currentJob)) {
        return;
      }

      const resumeAfter = currentJob.lastSeq;
      let retryMs: number | undefined;

      try {
        for await (const rawProgress of this.options.transport.progress(jobId, resumeAfter, signal, (ms) => {
          retryMs = ms;
        })) {
          if (signal.aborted || myGen !== this.streamGeneration || this.disposed) return;
          const parsed = StudioProgressSchema.safeParse(rawProgress);
          if (!parsed.success) continue;
          if (parsed.data.data.seq > resumeAfter) reconnectAttempt = 0;
          await this.applyProgressMessage(parsed.data, projectId, signal);
          const updated = this.state.activeJob;
          // A page can replay a historical wait followed by its answer.
          if (
            !updated ||
            TERMINAL_STATUSES.has(updated.status) ||
            (parsed.data.type === "snapshot" && pauseProgress(updated))
          ) {
            return;
          }
        }

        // Stream closed cleanly without a terminal event: resume monotonically or snapshot-fallback.
        if (signal.aborted || myGen !== this.streamGeneration || this.disposed) return;
        const latest = this.state.activeJob;
        if (!latest || pauseProgress(latest)) return;

        // The Worker intentionally closes bounded SSE pages and tells us
        // when to request the next one, including for empty pages.
        if (retryMs !== undefined) {
          await delay(retryMs, signal);
          continue;
        }
        reconnectAttempt += 1;
        this.appendTechnicalLog({
          at: this.isoNow(),
          jobId,
          seq: latest.lastSeq,
          type: "transport",
          stage: latest.stage,
          status: "warning",
          detail: `Progress stream closed at seq ${latest.lastSeq}; resuming (attempt ${reconnectAttempt})`,
        });

        if (reconnectAttempt > this.maxReconnectAttempts) {
          const recovered = await this.recoverViaHttpSnapshot(jobId, projectId, signal);
          if (
            !recovered ||
            !this.options.transport.job ||
            !this.state.activeJob ||
            pauseProgress(this.state.activeJob)
          )
            return;
          reconnectAttempt = 0;
          await delay(Math.max(1500, this.reconnectDelayMs), signal);
          continue;
        }

        this.update({
          activeJob: { ...latest, streamMode: "reconnecting" },
        });
        await delay(this.reconnectDelayMs, signal);
      } catch (error) {
        if (signal.aborted || myGen !== this.streamGeneration || this.disposed) return;
        const latest = this.state.activeJob;
        if (!latest || pauseProgress(latest)) return;

        if (this.stopOnAccessLoss(error)) return;
        const pruned = isCursorPrunedError(error);
        this.appendTechnicalLog({
          at: this.isoNow(),
          jobId,
          seq: latest.lastSeq,
          type: "transport",
          stage: latest.stage,
          status: "warning",
          detail: pruned
            ? `SSE cursor pruned after seq ${latest.lastSeq}; switching to HTTP snapshot fallback`
            : `SSE error at seq ${latest.lastSeq}: ${error instanceof Error ? error.message : String(error)}`,
        });

        const inactive = (error as { code?: string })?.code === "PROGRESS_INACTIVE";
        if (inactive && this.session) {
          this.update({ activeJob: { ...latest, streamMode: "reconnecting" } });
          await this.resumeProgress(signal);
          return;
        }

        if (pruned || inactive) {
          const recovered = await this.recoverViaHttpSnapshot(jobId, projectId, signal);
          if (!recovered || !this.state.activeJob || pauseProgress(this.state.activeJob)) {
            return;
          }
          reconnectAttempt = 0;
          continue;
        }

        reconnectAttempt += 1;
        if (reconnectAttempt > this.maxReconnectAttempts) {
          const recovered = await this.recoverViaHttpSnapshot(jobId, projectId, signal);
          if (
            !recovered ||
            !this.options.transport.job ||
            !this.state.activeJob ||
            pauseProgress(this.state.activeJob)
          )
            return;
          reconnectAttempt = 0;
          await delay(Math.max(1500, this.reconnectDelayMs), signal);
          continue;
        }
        this.update({
          activeJob: { ...latest, streamMode: "reconnecting" },
        });
        await delay(this.reconnectDelayMs, signal);
      }
    }
  }

  private async recoverViaHttpSnapshot(jobId: string, projectId: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    const active = this.state.activeJob;
    if (active && active.jobId === jobId) {
      this.update({ activeJob: { ...active, streamMode: "snapshot_fallback" } });
    }

    const transportWithSnapshot = this.options.transport as StudioTransport & {
      fetchProgressSnapshot?: (id: string, sig: AbortSignal) => Promise<StudioProgress>;
    };
    const snapshotFn = this.options.fetchProgressSnapshot ?? transportWithSnapshot.fetchProgressSnapshot;

    try {
      let snapshot: StudioProgress | null = null;
      if (snapshotFn) {
        snapshot = StudioProgressSchema.parse(await snapshotFn(jobId, signal));
      } else {
        for await (const msg of this.options.transport.progress(jobId, 0, signal)) {
          const parsed = StudioProgressSchema.safeParse(msg);
          if (parsed.success) {
            snapshot = parsed.data;
            if (parsed.data.type === "snapshot" || TERMINAL_STATUSES.has(parsed.data.data.status)) {
              break;
            }
          }
        }
      }

      if (snapshot) {
        await this.applyProgressMessage(snapshot, projectId, signal, true);
        return true;
      }
    } catch (error) {
      if (signal.aborted || this.stopOnAccessLoss(error)) return false;
      this.appendTechnicalLog({
        at: this.isoNow(),
        jobId,
        seq: this.state.activeJob?.lastSeq ?? 0,
        type: "transport",
        stage: this.state.activeJob?.stage ?? "snapshot",
        status: "warning",
        detail: `HTTP snapshot fallback failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    if (signal.aborted) return false;
    try {
      if (this.session) {
        await this.refreshWorkspace(signal);
        return !signal.aborted && !!this.state.activeJob;
      }
      const project = await this.options.transport.project(projectId, signal);
      if (signal.aborted) return false;
      this.syncProjectPointers(project);
      return true;
    } catch {
      return false;
    }
  }

  private async applyProgressMessage(
    message: StudioProgress,
    projectId: string,
    signal: AbortSignal,
    fromSnapshotFallback = false,
  ): Promise<void> {
    const active = this.state.activeJob;
    if (!active || message.data.jobId !== active.jobId) return;

    const seq = message.data.seq;
    if (signal.aborted || this.disposed) return;
    if (this.session && (seq > active.lastSeq + 1 || message.type === "snapshot" || pauseProgress(message.data))) {
      await this.hydrate(projectId, {}, signal);
      if (
        this.disposed ||
        signal.aborted ||
        this.state.activeJob?.jobId !== active.jobId ||
        pauseProgress(message.data)
      )
        return;
    }
    // Enforce strict monotonic seq on incremental events; snapshots may reset after cursor prune.
    if (message.type === "event" && seq <= active.lastSeq) {
      return;
    }
    if (message.type === "snapshot" && !fromSnapshotFallback && seq < active.lastSeq) {
      return;
    }

    const nextUsage = { ...this.state.usageByUnit };
    if (message.data.usage) {
      const usageKey = `${message.data.jobId}:${message.data.operationId ?? "job"}:${seq}:${message.data.usage.unit}`;
      if (!this.seenUsageKeys.has(usageKey)) {
        this.seenUsageKeys.add(usageKey);
        nextUsage[message.data.usage.unit] = (nextUsage[message.data.usage.unit] ?? 0) + message.data.usage.amount;
      }
    }

    const nextSeq = Math.max(active.lastSeq, seq);
    const nextJob: ActiveJobState = {
      ...active,
      status: message.data.status,
      stage: message.data.stage,
      lastSeq: nextSeq,
      streamMode: pauseProgress(message.data) ? "idle" : fromSnapshotFallback ? "snapshot_fallback" : "sse",
      ...(message.data.revision !== undefined
        ? { revision: message.data.revision }
        : active.revision !== undefined
          ? { revision: active.revision }
          : {}),
      ...(message.data.buildId !== undefined
        ? { buildId: message.data.buildId }
        : active.buildId !== undefined
          ? { buildId: active.buildId }
          : {}),
      ...(message.data.operationId !== undefined
        ? { operationId: message.data.operationId }
        : active.operationId !== undefined
          ? { operationId: active.operationId }
          : {}),
      ...(message.data.errorCode !== undefined ? { errorCode: message.data.errorCode } : {}),
      updatedAt: message.data.at,
    };

    const nextRevisions = { ...this.state.revisions };
    let originalRevision = this.state.originalRevision;
    let draftRevision = this.state.draftRevision;
    let bestRevisionId = this.state.bestRevisionId;

    // Workspace progress can describe a preview or a historical check. Only the snapshot owns version pointers.
    if (!this.session && message.data.revision !== undefined && message.data.revision > 0) {
      const revNum = message.data.revision;
      if (originalRevision === null) originalRevision = revNum;
      draftRevision = revNum;
      if (bestRevisionId === null && message.data.status === "succeeded") {
        bestRevisionId = revNum;
      }
      const existing = nextRevisions[revNum];
      nextRevisions[revNum] = {
        revision: revNum,
        parentRevision: existing?.parentRevision ?? (revNum > 1 ? revNum - 1 : null),
        jobId: message.data.jobId,
        ...(existing?.sourceManifestDigest ? { sourceManifestDigest: existing.sourceManifestDigest } : {}),
        ...(message.data.buildId
          ? { buildId: message.data.buildId }
          : existing?.buildId
            ? { buildId: existing.buildId }
            : {}),
        ...(existing?.artifactDigest ? { artifactDigest: existing.artifactDigest } : {}),
        summary: existing?.summary ?? `Version v${revNum} updated.`,
        createdAt: existing?.createdAt ?? message.data.at,
      };
    }

    this.update({
      activeJob: nextJob,
      usageByUnit: nextUsage,
      revisions: nextRevisions,
      originalRevision,
      draftRevision,
      bestRevisionId,
    });

    this.appendTechnicalLog({
      at: message.data.at,
      jobId: message.data.jobId,
      seq: message.data.seq,
      type: message.type,
      stage: message.data.stage,
      status: message.data.status,
      ...(message.data.operationId ? { operationId: message.data.operationId } : {}),
      detail: `${message.type}:${message.data.stage} (${message.data.status})${
        message.data.buildId ? ` build=${message.data.buildId}` : ""
      }${message.data.errorCode ? ` err=${message.data.errorCode}` : ""}`,
    });

    const buildIdToMount = message.data.buildId;
    const revForMount = message.data.revision ?? nextJob.revision ?? this.state.draftRevision ?? 1;

    if (this.session) {
      if (buildIdToMount && buildIdToMount !== this.state.activePreviewBuildId) await this.hydrate(projectId, {}, signal);
      return;
    }
    if (buildIdToMount && message.type === "event" && message.data.kind === "mount") {
      await this.mountOrQueuePreview(buildIdToMount, revForMount, signal);
    }

    if (signal.aborted) return;
    if (TERMINAL_STATUSES.has(message.data.status)) {
      if (message.data.status === "succeeded") {
        if (
          buildIdToMount &&
          this.state.activePreviewBuildId !== buildIdToMount &&
          this.state.pendingPreview?.buildId !== buildIdToMount
        ) {
          await this.mountOrQueuePreview(buildIdToMount, revForMount, signal);
        }
        await this.reconcileProjectAfterTerminal(projectId, message.data.jobId, message.data.status, signal);
        if (signal.aborted) return;
        const revLabel = nextJob.revision !== undefined ? `v${nextJob.revision}` : "new build";
        this.appendMessage(
          "assistant",
          this.state.pendingPreview
            ? `Version ${revLabel} is ready. Finish your current run, then switch or compare when ready.`
            : `Version ${revLabel} is ready to play.`,
          { ...(nextJob.revision !== undefined ? { revision: nextJob.revision } : {}), jobId: nextJob.jobId },
        );
      } else if (message.data.status === "failed") {
        const code = message.data.errorCode ?? "JOB_FAILED";
        this.setNotice("error", code, "The build stopped. Your previous version is still available.");
        this.appendMessage(
          "assistant",
          "The update could not finish. Your previous playable version remains active.",
          { jobId: nextJob.jobId },
        );
      }
    }
  }

  private async reconcileProjectAfterTerminal(
    projectId: string,
    _jobId: string,
    status: StudioJobStatus,
    signal: AbortSignal,
  ): Promise<void> {
    if (status !== "succeeded" || signal.aborted) return;
    try {
      const project = await this.options.transport.project(projectId, signal);
      if (signal.aborted) return;
      this.syncProjectPointers(project);
      if (project.currentRevision !== null) {
        const rev = await this.options.transport
          .revision(projectId, project.currentRevision, signal)
          .catch(() => null);
        if (rev && !signal.aborted) {
          const existing = this.state.revisions[rev.revision];
          this.update({
            revisions: {
              ...this.state.revisions,
              [rev.revision]: {
                revision: rev.revision,
                parentRevision: rev.parentRevision,
                jobId: rev.jobId,
                sourceManifestDigest: rev.sourceManifestDigest,
                ...(existing?.buildId ? { buildId: existing.buildId } : {}),
                ...(existing?.artifactDigest ? { artifactDigest: existing.artifactDigest } : {}),
                summary: existing?.summary ?? `Version v${rev.revision} sealed.`,
                createdAt: rev.createdAt,
              },
            },
          });
        }
      }
    } catch {
      // Optional reconciliation: existing local pointers remain consistent.
    }
  }

  private syncProjectPointers(project: StudioProject): void {
    this.update({
      projectId: project.projectId,
      engine: project.engine,
      originalRevision: this.state.originalRevision ?? (project.revisionCount > 0 ? 1 : null),
      draftRevision: project.currentRevision ?? this.state.draftRevision,
      bestRevisionId: project.bestRevision ?? this.state.bestRevisionId,
    });
  }

  /** A new selection can keep the current frame, or wait for a cover before mounting. */
  invalidatePreviewRequest(): void {
    this.previewTargetGeneration++;
  }

  private queueIfPlaying(buildId: string, revision: number): boolean {
    const live = this.state.activePreview;
    if (!live || !(Date.parse(live.expiresAt) > this.now()) || !this.isUserActivelyPlaying()) return false;
    this.update({
      pendingPreview: { buildId, revision, readyAt: this.isoNow(), reason: "user_playing" },
    });
    return true;
  }

  private async discardPreviewGrant(identity: PlayMountConfig["identity"]): Promise<void> {
    const active = this.state.activePreview?.mount.identity;
    if (active?.mountId === identity.mountId && active.generation === identity.generation) return;
    await this.options.transport.revoke(identity.mountId, identity.generation).catch(() => {});
  }

  /**
   * Respects user-input priority: NEVER force-swaps the active live preview while the player
   * is actively controlling the game. Queues candidate builds until the user switches or pauses.
   */
  async mountOrQueuePreview(
    buildId: string,
    revision: number,
    signal?: AbortSignal,
    opts?: { readonly forceSwap?: boolean },
  ): Promise<"mounted" | "queued" | "rejected"> {
    const sessionSignal = this.session?.signal;
    if (this.disposed || signal?.aborted || sessionSignal?.aborted) return "rejected";
    // A queued selection supersedes older grants even though it sends no request.
    const target = ++this.previewTargetGeneration;
    if (!opts?.forceSwap && this.queueIfPlaying(buildId, revision)) return "queued";

    const request = ++this.previewRequestGeneration;
    const requestSignal = signal && sessionSignal && signal !== sessionSignal
      ? AbortSignal.any([signal, sessionSignal])
      : signal ?? sessionSignal ?? new AbortController().signal;
    const stale = () => this.disposed || requestSignal.aborted ||
      target !== this.previewTargetGeneration || request !== this.previewRequestGeneration;
    const preview = await this.options.transport.preview(buildId, requestSignal).catch((error: unknown) => {
      if (stale()) return null;
      throw error;
    });
    if (!preview) return "rejected";
    const ref = this.state.workspace?.preview;
    const identity = preview.mount.identity;
    if (
      stale() ||
      (this.session &&
        (preview.build.status === "rejected" ||
          !(Date.parse(preview.expiresAt) > this.now()) ||
          (!opts?.forceSwap && ref?.buildId !== buildId) ||
          (ref?.buildId === buildId &&
            (ref.artifactDigest !== preview.build.artifactDigest || ref.revision !== preview.build.revision)))) ||
      preview.build.buildId !== buildId ||
      !("buildId" in identity) ||
      identity.buildId !== buildId ||
      identity.artifactDigest !== preview.build.artifactDigest ||
      ((this.session || this.options.transport.job) &&
        (preview.build.projectId !== this.state.projectId || preview.build.revision !== revision))
    ) {
      await this.discardPreviewGrant(identity);
      return "rejected";
    }
    const originCheck = extractOriginFromPreviewUrl(preview.url, {
      ...this.options.previewPolicy,
      ...(this.session ? { mountIdentity: identity } : {}),
      allowDesktopLocal: this.state.mode === "desktop",
      allowCloudPrivatePreview: true,
      ...(this.options.originConfig ? { originConfig: this.options.originConfig } : {}),
    });

    if (!originCheck.ok) {
      await this.discardPreviewGrant(identity);
      if (!stale()) this.setNotice("error", "PREVIEW_ORIGIN_REJECTED", originCheck.reason);
      return "rejected";
    }

    if (!opts?.forceSwap && this.queueIfPlaying(buildId, revision)) {
      await this.discardPreviewGrant(identity);
      return "queued";
    }

    const previous = this.state.activePreview;
    const nextPreview: ActivePreviewState = {
      build: preview.build,
      mount: preview.mount,
      url: preview.url,
      origin: originCheck.origin,
      originKind: originCheck.kind,
      expiresAt: preview.expiresAt,
      revision: preview.build.revision || revision,
    };

    const existingRev = this.state.revisions[nextPreview.revision];
    const nextRevisions: Record<number, StudioRevisionRecord> = {
      ...this.state.revisions,
      [nextPreview.revision]: {
        revision: nextPreview.revision,
        parentRevision: existingRev?.parentRevision ?? (nextPreview.revision > 1 ? nextPreview.revision - 1 : null),
        jobId: existingRev?.jobId ?? this.state.activeJob?.jobId ?? "mount",
        sourceManifestDigest: preview.build.sourceManifestDigest,
        buildId: preview.build.buildId,
        artifactDigest: preview.build.artifactDigest,
        summary: existingRev?.summary ?? `Preview build ready for v${nextPreview.revision}.`,
        createdAt: existingRev?.createdAt ?? this.isoNow(),
      },
    };

    const pendingMatches = this.state.pendingPreview?.buildId === buildId;
    this.update({
      activePreview: nextPreview,
      activePreviewBuildId: preview.build.buildId,
      pendingPreview: pendingMatches ? null : this.state.pendingPreview,
      revisions: nextRevisions,
      ...(this.state.originalRevision === null ? { originalRevision: nextPreview.revision } : {}),
      ...(!this.session && this.state.bestRevisionId === null ? { bestRevisionId: nextPreview.revision } : {}),
    });

    this.diagnostics.authorizeMount({
      projectId: preview.build.projectId,
      jobId: existingRev?.jobId ?? this.state.activeJob?.jobId ?? "preview",
      revision: nextPreview.revision,
      buildId: preview.build.buildId,
      artifactDigest: preview.build.artifactDigest,
      mountId: preview.mount.identity.mountId,
      generation: preview.mount.identity.generation,
      previewUrl: preview.url,
      expiresAt: preview.expiresAt,
      mountConfig: preview.mount,
    });
    this.update({ diagnosticState: this.diagnostics.getState() });

    if (
      previous &&
      (previous.mount.identity.mountId !== preview.mount.identity.mountId ||
        previous.mount.identity.generation !== preview.mount.identity.generation)
    ) {
      void this.options.transport
        .revoke(previous.mount.identity.mountId, previous.mount.identity.generation)
        .catch(() => {
          // Revocation failure should not crash the new preview mount.
        });
    }

    return "mounted";
  }

  /**
   * Explicitly switches to the queued candidate preview once the user chooses to inspect/play it.
   */
  async applyPendingPreview(signal?: AbortSignal): Promise<"mounted" | "none" | "rejected"> {
    const pending = this.state.pendingPreview;
    if (!pending) return "none";
    this.update({ stageInteraction: "paused", userInputActive: false });
    const result = await this.mountOrQueuePreview(pending.buildId, pending.revision, signal, { forceSwap: true });
    return result === "mounted" ? "mounted" : "rejected";
  }

  /**
   * Opens paired before/after same-action comparison state between `bestRevisionId` and candidate.
   */
  openComparison(params: {
    readonly baseline: ReplayComparisonSide;
    readonly candidate: ReplayComparisonSide;
    readonly force?: boolean;
  }): PairedActionComparisonState | null {
    if (!params.force && this.isUserActivelyPlaying()) {
      this.setNotice(
        "info",
        "COMPARISON_DEFERRED",
        `Pause to compare v${params.candidate.revision} with the previous version.`,
      );
      return null;
    }
    const evaluation = evaluatePairedComparison(params.baseline, params.candidate);
    const comparison: PairedActionComparisonState = {
      baseline: params.baseline,
      candidate: params.candidate,
      evaluation,
      openedAt: this.isoNow(),
      activeSide: "split",
    };
    this.update({
      comparison,
      stageInteraction: "comparing",
      userInputActive: false,
    });
    return comparison;
  }

  setComparisonViewSide(side: PairedActionComparisonState["activeSide"]): void {
    if (!this.state.comparison) return;
    this.update({
      comparison: { ...this.state.comparison, activeSide: side },
    });
  }

  closeComparison(): void {
    if (!this.state.comparison) return;
    this.update({
      comparison: null,
      stageInteraction: "paused",
    });
  }

  /**
   * Keeps the compared candidate revision and promotes `bestRevisionId` to it.
   */
  async keepCandidate(opts?: {
    readonly commandId?: string;
    readonly signal?: AbortSignal;
  }): Promise<StudioJob | null> {
    const comparison = this.state.comparison;
    const candidateRev = comparison?.candidate.revision ?? this.state.draftRevision;
    if (!this.state.projectId || candidateRev === null) return null;

    const commandId = opts?.commandId ?? this.generateId("keep");
    if (this.session) {
      const page = this.state.workspace;
      const guard = page?.revisions.items.find(item => item.revision === candidateRev)?.keepGuard;
      if (!guard || !page?.project.currentRevision) throw Error("REVISION_CONFLICT");
      await this.session.transport.selectRevision(this.state.projectId, "keep", page.project.currentRevision,
        candidateRev, commandId, opts?.signal ?? this.session.signal, guard);
      this.update({ comparison: null });
      await this.refreshWorkspace();
      return null;
    }
    const controller = new AbortController();
    const job = await this.options.transport.edit(
      {
        commandId,
        projectId: this.state.projectId,
        baseRevision: this.state.draftRevision ?? candidateRev,
        change: { kind: "keep", revision: candidateRev },
      },
      opts?.signal ?? controller.signal,
    );

    this.update({
      bestRevisionId: candidateRev,
      draftRevision: candidateRev,
      comparison: null,
      stageInteraction: "paused",
      notice: null,
    });

    const candidateBuildId = comparison?.candidate.buildId ?? this.state.revisions[candidateRev]?.buildId;
    if (candidateBuildId && candidateBuildId !== this.state.activePreviewBuildId) {
      await this.mountOrQueuePreview(candidateBuildId, candidateRev, opts?.signal, { forceSwap: true });
    }
    this.appendMessage("system", `Version v${candidateRev} is now active.`, {
      revision: candidateRev,
      jobId: job.jobId,
    });
    return job;
  }

  /**
   * Keeps or restores `bestRevisionId` without destroying revision history.
   */
  async restoreBest(opts?: {
    readonly commandId?: string;
    readonly signal?: AbortSignal;
  }): Promise<StudioJob | null> {
    const bestRev =
      this.state.bestRevisionId ?? this.state.comparison?.baseline.revision ?? this.state.originalRevision;
    if (!this.state.projectId || bestRev === null) return null;

    const commandId = opts?.commandId ?? this.generateId("restore");
    const controller = new AbortController();
    const job = await this.options.transport.edit(
      {
        commandId,
        projectId: this.state.projectId,
        baseRevision: this.state.draftRevision ?? bestRev,
        change: { kind: "restore", revision: bestRev },
      },
      opts?.signal ?? this.session?.signal ?? controller.signal,
    );

    const baselineBuildId = this.state.comparison?.baseline.buildId ?? this.state.revisions[bestRev]?.buildId;

    this.update({
      bestRevisionId: bestRev,
      draftRevision: bestRev,
      pendingPreview: null,
      comparison: null,
      stageInteraction: "paused",
      notice: null,
    });

    if (baselineBuildId && baselineBuildId !== this.state.activePreviewBuildId) {
      await this.mountOrQueuePreview(baselineBuildId, bestRev, opts?.signal, { forceSwap: true });
    }
    if (this.options.transport.job) {
      // Cloud restoration appends an immutable copy. Future edits must use
      // that new head while the mounted best remains the original build.
      await this.reconcileProjectAfterTerminal(
        job.projectId,
        job.jobId,
        job.status,
        opts?.signal ?? this.session?.signal ?? controller.signal,
      );
    }
    this.appendMessage("system", `Restored v${bestRev}.`, {
      revision: bestRev,
      jobId: job.jobId,
    });
    return job;
  }

  recordPublishedRelease(result: StudioPublishResult): void {
    this.update({
      publishedReleaseId: result.releaseId,
      publishedRevision: result.revision,
      publishedShareUrl: result.shareUrl,
    });
    this.appendMessage("system", `Published version v${result.revision}. Share link ready.`, {
      revision: result.revision,
    });
  }

  async publishBest(signal?: AbortSignal): Promise<StudioPublishResult> {
    if (!this.options.onPublish) {
      throw new Error("Publishing handler is not configured for this runtime");
    }
    if (!this.state.projectId) {
      throw new Error("Create or fork a project before publishing");
    }
    const revision = this.state.bestRevisionId ?? this.state.draftRevision ?? this.state.originalRevision;
    if (revision === null) {
      throw new Error("No playable revision available to publish");
    }
    const buildId = this.state.revisions[revision]?.buildId ?? null;
    const controller = new AbortController();
    const result = await this.options.onPublish(
      {
        projectId: this.state.projectId,
        revision,
        buildId,
        title: this.state.title,
      },
      signal ?? controller.signal,
    );
    this.recordPublishedRelease(result);
    return result;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.visibilityDocument?.removeEventListener?.("visibilitychange", this.onVisibility);
    this.session?.dispose();
    this.stopProgressStream();
    this.diagnostics.disarm("runtime_disposed");
    if (this.state.activePreview) {
      const { mountId, generation } = this.state.activePreview.mount.identity;
      void this.options.transport.revoke(mountId, generation).catch(() => {
        // ignore revoke failures on dispose
      });
    }
    this.listeners.clear();
    this.state = {
      ...this.state,
      activePreview: null,
      activePreviewBuildId: null,
      activeJob: null,
      pendingPreview: null,
    };
  }
}

export function createStudioRuntime(options: StudioRuntimeOptions): StudioRuntimeController {
  return new StudioRuntimeController(options);
}
