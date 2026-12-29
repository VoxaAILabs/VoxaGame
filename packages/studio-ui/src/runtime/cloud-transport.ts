import {
  STUDIO_V2_ACCEPT,
  AnswerSchema,
  MeSchema,
  PageSchema,
  PatchSchema,
  SummarySchema,
  WorkspaceSchema,
  PublishSchema,
  CheckingSchema,
  PublishedSchema,
  RepairSchema,
  WorkspaceErrorSchema,
  type Me,
  type Page,
  type Summary,
  type Workspace,
  type KeepGuard,
  type Publish,
  type Checking,
  type Published,
  type WorkspaceError,
} from "@pressmake/cloud-contract";
import { RuntimeFaultSchema, type RuntimeFault, type StudioModelChoice } from "@pressmake/protocol/studio";
import { PlayIdSchema } from "@pressmake/protocol/play";
import type { WorkspaceCursor, CoverTarget } from "./workspace.js";
import {
  RemixProvenanceSchema,
  PlayMountConfigSchema,
  StudioBuildSchema,
  StudioErrorCodeSchema,
  StudioForkRequestSchema,
  StudioForkResponseSchema,
  StudioJobSchema,
  StudioProjectSchema,
  StudioRevisionSchema,
  WEB_STUDIO_ROUTES,
  type PlayMountConfig,
  type StudioBuild,
  type StudioErrorCode,
  type StudioForkRequest,
  type StudioForkResponse,
  type StudioJob,
  type StudioProject,
  type StudioRevision,
} from "@pressmake/cloud-contract";
import {
  StudioDiagnosticReceiptSchema,
  StudioFrameCaptureSchema,
  StudioProgressSchema,
  StudioStartSchema,
  type StudioDiagnosticReceipt,
  type StudioFrameCapture,
  type StudioProgress,
  type StudioStart,
} from "@pressmake/protocol/studio";
import type { StudioEdit, StudioTransport } from "../transport.js";

export class StudioTransportError extends Error {
  readonly code: StudioErrorCode | string;
  readonly status: number;
  readonly retryable: boolean;
  details?: WorkspaceError;

  constructor(message: string, options: { code: StudioErrorCode | string; status?: number; retryable?: boolean }) {
    super(message);
    this.name = "StudioTransportError";
    this.code = options.code;
    this.status = options.status ?? 500;
    this.retryable = options.retryable ?? false;
  }
}

export interface RemixProvenanceInfo {
  readonly releaseId: string;
  readonly title: string;
  readonly attribution?: string;
  readonly engine: "phaser-2d" | "three-3d";
  readonly expectedManifestDigest: string;
  readonly allowed: boolean;
  readonly editableSnapshot: boolean;
  readonly sourceReleaseId?: string;
  readonly contextualPromptStarter: string;
  readonly returnUrl?: string;
}

export interface CloudStudioTransportOptions {
  readonly baseOrigin?: string;
  readonly apiPrefix?: string;
  readonly playApiPrefix?: string;
  readonly fetchImpl?: typeof fetch;
  readonly headers?: () => Record<string, string>;
}

export interface SseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data: string;
}

// One child signal per cloud read. Only time spent waiting for headers or
// the next bytes counts, never time the consumer spends processing an event.
class ProgressRequest {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal;

  constructor(parent: AbortSignal) {
    this.signal = AbortSignal.any([parent, this.controller.signal]);
  }

  private async read<T>(start: () => Promise<T>): Promise<T> {
    const { signal } = this;
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      this.controller.abort(new StudioTransportError("No progress received for 15 seconds", {
        code: "PROGRESS_INACTIVE", status: 408, retryable: true,
      }));
    }, 15_000);
    // Some fetch adapters do not reject on abort. Release the caller even then.
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([aborted, start()]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  headers(send: () => Promise<Response>) {
    return this.read(async () => {
      const response = await send();
      if (this.signal.aborted) void response.body?.cancel().catch(() => {});
      return response;
    });
  }

  chunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
    return this.read(async () => {
      let chunk = await reader.read();
      while (!chunk.done && !chunk.value.byteLength) chunk = await reader.read();
      return chunk;
    });
  }

  async text(response: Response): Promise<string> {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let result = "";
    try {
      for (;;) {
        const { done, value } = await this.chunk(reader);
        if (done) return result + decoder.decode();
        result += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      // A missing error body cannot turn a known access failure into a retry.
      if ([401, 403, 404].includes(response.status)) throw buildErrorFromResponse(response.status, null);
      throw error;
    } finally {
      releaseReader(reader);
    }
  }
}

function releaseReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  // A broken underlying source can also leave its cancellation promise pending.
  void reader.cancel().catch(() => {});
  reader.releaseLock();
}

/**
 * Streaming Server-Sent Events parser supporting arbitrary chunk boundaries and multi-line `data:` blocks.
 */
export function parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onRetry?: (ms: number) => void,
): AsyncIterable<SseFrame> {
  return parseProgressStream(body, signal, onRetry);
}

async function* parseProgressStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onRetry?: (ms: number) => void,
  request?: ProgressRequest,
): AsyncIterable<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName: string | undefined;
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const flush = (): SseFrame | null => {
    if (dataLines.length === 0) {
      eventName = undefined;
      eventId = undefined;
      return null;
    }
    const frame: SseFrame = {
      ...(eventId !== undefined ? { id: eventId } : {}),
      ...(eventName !== undefined ? { event: eventName } : {}),
      data: dataLines.join("\n"),
    };
    eventName = undefined;
    eventId = undefined;
    dataLines = [];
    return frame;
  };

  try {
    while (!signal.aborted) {
      const { value, done } = request ? await request.chunk(reader) : await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let lineEnd = buffer.indexOf("\n");
      while (lineEnd >= 0) {
        let line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);

        if (line === "") {
          const frame = flush();
          if (frame) yield frame;
        } else if (!line.startsWith(":")) {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          let val = colon < 0 ? "" : line.slice(colon + 1);
          if (val.startsWith(" ")) val = val.slice(1);
          if (field === "retry" && /^[0-9]+$/.test(val)) onRetry?.(Math.min(60_000, Math.max(100, Number(val))));
          else if (field === "data") dataLines.push(val);
          else if (field === "event") eventName = val;
          else if (field === "id" && !val.includes("\0")) eventId = val;
        }
        lineEnd = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith("data:")) {
          const val = rawLine.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      }
    }
    const trailing = flush();
    if (trailing && !signal.aborted) yield trailing;
  } finally {
    releaseReader(reader);
  }
}

export interface CloudStudioTransport extends StudioTransport {
  readonly mode: "cloud";
  readonly ownerSignal?: AbortSignal;
  bindOwner?(id: string): void;
  findCommand?(commandId: string, signal: AbortSignal): Promise<Pick<StudioJob, "commandId" | "userId" | "projectId" | "jobId"> | null>;
  fetchMe(signal: AbortSignal, returnTo?: string): Promise<Me>;
  listProjects(signal: AbortSignal, cursor?: string): Promise<Page<Summary>>;
  loadWorkspace(projectId: string, signal: AbortSignal, cursors?: WorkspaceCursor): Promise<Workspace>;
  renameProject(projectId: string, title: string, ifMetadataVersion: number, signal: AbortSignal): Promise<Summary>;
  markOpened(projectId: string, signal: AbortSignal): Promise<Summary>;
  archiveProject(projectId: string, signal: AbortSignal): Promise<void>;
  selectRevision(
    projectId: string,
    op: "restore" | "keep",
    baseRevision: number,
    revision: number,
    commandId: string,
    signal: AbortSignal,
    guard?: KeepGuard,
  ): Promise<void>;
  buildRevision(
    projectId: string,
    baseRevision: number,
    commandId: string,
    signal: AbortSignal,
  ): Promise<StudioJob>;
  submitRepair(
    projectId: string,
    baseRevision: number,
    diagnosticId: string,
    commandId: string,
    signal: AbortSignal,
    modelChoice?: StudioModelChoice,
  ): Promise<StudioJob>;
  answerDecision(jobId: string, answer: string, commandId: string, signal: AbortSignal, decisionSeq?: number): Promise<StudioJob>;
  saveRuntimeFault(fault: RuntimeFault, signal: AbortSignal): Promise<string>;
  publishProject(projectId: string, input: Publish, signal: AbortSignal): Promise<Published | Checking>;
  uploadCover(projectId: string, target: CoverTarget, blob: Blob, signal: AbortSignal): Promise<string>;
  job(jobId: string, signal: AbortSignal): Promise<StudioJob>;
  fetchProgressSnapshot(jobId: string, signal: AbortSignal): Promise<StudioProgress>;
  fetchRemixProvenance(releaseId: string, signal: AbortSignal): Promise<RemixProvenanceInfo | null>;
}

function unwrap(payload: unknown): unknown {
  if (payload && typeof payload === "object" && "ok" in payload) {
    if (payload.ok === true && "data" in payload) return payload.data;
    if (payload.ok === false && "error" in payload) return payload.error;
  }
  return payload;
}

function buildErrorFromResponse(status: number, body: unknown): StudioTransportError {
  const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const rawCode =
    typeof rec?.code === "string"
      ? rec.code
      : typeof rec?.error === "string"
        ? rec.error
        : status === 410
          ? "CURSOR_PRUNED"
          : status === 503
            ? "STUDIO_DISABLED"
            : "TRANSPORT_ERROR";
  const parsedCode = StudioErrorCodeSchema.safeParse(rawCode);
  const code = parsedCode.success ? parsedCode.data : rawCode;
  const message =
    typeof rec?.message === "string" && rec.message.trim()
      ? rec.message
      : `Studio request failed with status ${status} (${code})`;
  const retryable = status === 408 || status === 429 || status >= 500;
  const error = new StudioTransportError(message, { code, status, retryable });
  const details = WorkspaceErrorSchema.safeParse(body);
  if (details.success) error.details = details.data;
  return error;
}

export function createCloudStudioTransport(options: CloudStudioTransportOptions = {}): CloudStudioTransport {
  const apiPrefix = (options.apiPrefix ?? WEB_STUDIO_ROUTES.studioApi).replace(/\/+$/, "");
  const playApiPrefix = (options.playApiPrefix ?? WEB_STUDIO_ROUTES.playApi).replace(/\/+$/, "");
  const baseOrigin = options.baseOrigin ? options.baseOrigin.replace(/\/+$/, "") : "";
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  let owner: string | undefined;
  let ownerEpoch = new AbortController();

  const urlFor = (path: string): string => `${baseOrigin}${path}`;

  const jsonHeaders = (extra?: Record<string, string>): Record<string, string> => ({
    accept: "application/json",
    ...(options.headers ? options.headers() : {}),
    ...(extra ?? {}),
  });

  async function requestJson(path: string, init: RequestInit, progress?: ProgressRequest): Promise<unknown> {
    if (typeof fetchFn !== "function") {
      throw new StudioTransportError("Fetch API is unavailable in this environment", {
        code: "STUDIO_DISABLED",
        status: 503,
      });
    }
    const send = () => fetchFn(urlFor(path), {
      credentials: "same-origin",
      ...init,
      ...(progress ? { signal: progress.signal } : {}),
      headers: jsonHeaders({
        ...(init.headers as Record<string, string> | undefined),
        ...(owner && !path.startsWith(apiPrefix + "/me?") ? { "x-studio-owner": owner } : {}),
      }),
    });
    const response = progress ? await progress.headers(send) : await send();
    const text = progress ? await progress.text(response) : await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text.slice(0, 240) };
      }
    }
    if (!response.ok) {
      throw buildErrorFromResponse(response.status, unwrap(parsed));
    }
    const result = unwrap(parsed);
    const manifestDigest = response.headers.get("x-play-manifest-digest");
    return manifestDigest ? { manifest: result, manifestDigest } : result;
  }

  const fetchProgressSnapshot = async (jobId: string, signal: AbortSignal): Promise<StudioProgress> => {
    const raw = await requestJson(`${apiPrefix}/jobs/${encodeURIComponent(jobId)}/snapshot`, {
      method: "GET",
    }, new ProgressRequest(signal));
    const parsed = StudioProgressSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    return StudioProgressSchema.parse({ type: "snapshot", data: raw });
  };

  const projectPath = (id: string) => "/projects/" + encodeURIComponent(id);
  const v2 = (path: string, signal: AbortSignal, method = "GET", body?: unknown) => {
    const binary = body instanceof Blob;
    return requestJson(apiPrefix + path, {
      signal,
      method,
      cache: "no-store",
      headers: {
        accept: STUDIO_V2_ACCEPT,
        ...(body === undefined ? {} : { "content-type": binary ? body.type : "application/json" }),
      },
      ...(body === undefined ? {} : { body: binary ? body : JSON.stringify(body) }),
    });
  };
  return {
    mode: "cloud",
    get ownerSignal() {
      return ownerEpoch.signal;
    },
    bindOwner(id) {
      if (owner !== undefined && owner !== id) {
        ownerEpoch.abort();
        ownerEpoch = new AbortController();
      }
      owner = id;
    },
    async findCommand(commandId, signal) {
      try {
        const job = await v2("/commands/" + encodeURIComponent(commandId), signal) as Partial<StudioJob> | null;
        if (!owner || job?.commandId !== commandId || job.userId !== owner)
          throw new StudioTransportError("Command identity mismatch", { status: 403, code: "FORBIDDEN" });
        return { commandId, userId: owner, projectId: PlayIdSchema.parse(job.projectId), jobId: PlayIdSchema.parse(job.jobId) };
      } catch (error) {
        if (error instanceof StudioTransportError && error.status === 404) return null;
        throw error;
      }
    },
    async fetchMe(signal, returnTo = "/create") {
      return MeSchema.parse(await v2("/me?return_to=" + encodeURIComponent(returnTo), signal));
    },
    async listProjects(signal, cursor) {
      return PageSchema(SummarySchema).parse(
        await v2("/projects?limit=20" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""), signal),
      );
    },
    async loadWorkspace(id, signal, cursors = {}) {
      const query = new URLSearchParams({ ...cursors }).toString();
      return WorkspaceSchema.parse(await requestJson(apiPrefix + projectPath(id) + (query ? "?" + query : ""), {
        method: "GET", cache: "no-store", headers: { accept: STUDIO_V2_ACCEPT, "x-studio-rule-checks": "1", "x-studio-moments": "1" },
      }, new ProgressRequest(signal)));
    },
    async renameProject(id, title, ifMetadataVersion, signal) {
      return SummarySchema.parse(
        await v2(projectPath(id), signal, "PATCH", PatchSchema.parse({ op: "rename", title, ifMetadataVersion })),
      );
    },
    async markOpened(id, signal) {
      return SummarySchema.parse(await v2(projectPath(id), signal, "PATCH", { op: "opened" }));
    },
    async archiveProject(id, signal) {
      const value = await v2(projectPath(id), signal, "DELETE");
      if ((value as { archived: boolean })?.archived !== true) throw Error("Archive not confirmed");
    },
    async selectRevision(id, op, baseRevision, revision, commandId, signal, guard) {
      await v2(projectPath(id), signal, "PATCH", PatchSchema.parse({
        op, commandId, baseRevision, revision, ...(guard ? { guard } : {}),
      }));
    },
    async buildRevision(id, baseRevision, commandId, signal) {
      return StudioJobSchema.parse(
        await v2(projectPath(id) + "/commands", signal, "POST", {
          baseRevision,
          commandId,
          change: { kind: "build" },
        }),
      );
    },
    async submitRepair(id, baseRevision, diagnosticId, commandId, signal, modelChoice) {
      const change = RepairSchema.parse({ kind: "repair", diagnosticId, modelChoice });
      return StudioJobSchema.parse(
        await v2(projectPath(id) + "/commands", signal, "POST", { baseRevision, commandId, change }),
      );
    },
    async answerDecision(jobId, answer, commandId, signal, decisionSeq) {
      return StudioJobSchema.parse(
        await v2(
          "/jobs/" + encodeURIComponent(jobId) + "/answer",
          signal,
          "POST",
          AnswerSchema.parse({ answer, commandId, decisionSeq }),
        ),
      );
    },
    async saveRuntimeFault(fault, signal) {
      const result = (await v2(
        projectPath(fault.projectId) + "/diagnostics",
        signal,
        "POST",
        RuntimeFaultSchema.parse(fault),
      )) as { diagnosticId: string };
      if (!/^[a-zA-Z0-9_-]+$/.test(result?.diagnosticId ?? "")) throw Error("Invalid diagnostic");
      return result.diagnosticId;
    },
    async publishProject(id, input, signal) {
      const value = await v2(projectPath(id) + "/publish", signal, "POST", PublishSchema.parse(input));
      const result = PublishedSchema.or(CheckingSchema).parse(value);
      if (result.revision !== input.revision) throw Error("Publication revision mismatch");
      return result;
    },
    async uploadCover(id, target, blob, signal) {
      if (!blob.size || blob.size > 2097152 || !["image/webp", "image/jpeg", "image/png"].includes(blob.type))
        throw Error("Invalid cover");
      const query = new URLSearchParams({ buildId: target.buildId, revision: String(target.revision) });
      if (target.mountId && target.generation) {
        query.set("mountId", target.mountId);
        query.set("generation", String(target.generation));
      }
      const value = (await v2(projectPath(id) + "/covers?" + query, signal, "POST", blob)) as { coverId: string };
      if (!/^[0-9a-f]{64}$/.test(value?.coverId ?? "")) throw Error("Invalid cover digest");
      return value.coverId;
    },

    async job(jobId, signal) {
      return StudioJobSchema.parse(
        await requestJson(`${apiPrefix}/jobs/${encodeURIComponent(jobId)}`, { method: "GET", signal }),
      );
    },

    async start(input: StudioStart, signal: AbortSignal): Promise<StudioJob> {
      const checked = StudioStartSchema.parse(input);
      const raw = await requestJson(`${apiPrefix}/projects`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": checked.commandId },
        body: JSON.stringify(checked),
        signal,
      });
      return StudioJobSchema.parse(raw);
    },

    async fork(input: StudioForkRequest, signal: AbortSignal): Promise<StudioForkResponse> {
      const checked = StudioForkRequestSchema.parse(input);
      const raw = await requestJson(`${apiPrefix}/forks`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": checked.commandId },
        body: JSON.stringify(checked),
        signal,
      });
      return StudioForkResponseSchema.parse(raw);
    },

    async project(projectId: string, signal: AbortSignal): Promise<StudioProject> {
      const raw = await requestJson(`${apiPrefix}/projects/${encodeURIComponent(projectId)}`, {
        method: "GET",
        signal,
      });
      return StudioProjectSchema.parse(raw);
    },

    async revision(projectId: string, revision: number, signal: AbortSignal): Promise<StudioRevision> {
      const raw = await requestJson(
        `${apiPrefix}/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(String(revision))}`,
        { method: "GET", signal },
      );
      return StudioRevisionSchema.parse(raw);
    },

    async edit(input: StudioEdit, signal: AbortSignal): Promise<StudioJob> {
      const raw = await requestJson(`${apiPrefix}/projects/${encodeURIComponent(input.projectId)}/commands`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": input.commandId },
        body: JSON.stringify(input),
        signal,
      });
      return StudioJobSchema.parse(raw);
    },

    async *progress(
      jobId: string,
      afterSeq: number,
      signal: AbortSignal,
      onRetry?: (ms: number) => void,
    ): AsyncIterable<StudioProgress> {
      if (signal.aborted) return;
      if (typeof fetchFn !== "function") {
        throw new StudioTransportError("Fetch API is unavailable in this environment", {
          code: "STUDIO_DISABLED",
          status: 503,
        });
      }
      const query = afterSeq > 0 ? `?afterSeq=${encodeURIComponent(String(afterSeq))}` : "";
      const request = new ProgressRequest(signal);
      const url = urlFor(`${apiPrefix}/jobs/${encodeURIComponent(jobId)}/events${query}`);
      const response = await request.headers(() => fetchFn(url, {
        method: "GET",
        credentials: "same-origin",
        signal: request.signal,
        headers: {
          accept: "text/event-stream, application/json",
          ...(owner ? { "x-studio-owner": owner } : {}),
          ...(afterSeq > 0 ? { "last-event-id": String(afterSeq) } : {}),
          ...(options.headers ? options.headers() : {}),
        },
      }));

      if (response.status === 410) {
        void response.body?.cancel().catch(() => {});
        // Pruned SSE cursor: fall back to authoritative HTTP snapshot.
        yield await fetchProgressSnapshot(jobId, signal);
        return;
      }
      if (!response.ok) {
        const text = await request.text(response);
        let parsed: unknown = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = { message: text.slice(0, 240) };
        }
        throw buildErrorFromResponse(response.status, unwrap(parsed));
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        const payload = unwrap(JSON.parse(await request.text(response)));
        const direct = StudioProgressSchema.safeParse(payload);
        yield direct.success ? direct.data : StudioProgressSchema.parse({ type: "snapshot", data: payload });
        return;
      }

      if (!response.body) {
        yield await fetchProgressSnapshot(jobId, signal);
        return;
      }

      for await (const frame of parseProgressStream(response.body, request.signal, onRetry, request)) {
        if (signal.aborted) return;
        let payload: unknown;
        try {
          payload = JSON.parse(frame.data);
        } catch {
          continue;
        }
        const direct = StudioProgressSchema.safeParse(payload);
        if (direct.success) {
          yield direct.data;
          continue;
        }
        if (frame.event === "snapshot" || frame.event === "event") {
          const wrapped = StudioProgressSchema.safeParse({ type: frame.event, data: payload });
          if (wrapped.success) yield wrapped.data;
        }
      }
    },

    async cancel(jobId: string, commandId: string): Promise<void> {
      await requestJson(`${apiPrefix}/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": commandId },
        body: JSON.stringify({ commandId }),
      });
    },

    async preview(
      buildId: string,
      signal: AbortSignal,
    ): Promise<{
      build: StudioBuild;
      mount: PlayMountConfig;
      url: string;
      expiresAt: string;
    }> {
      const raw = (await requestJson(`${apiPrefix}/builds/${encodeURIComponent(buildId)}/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
        signal,
      })) as Record<string, unknown>;
      const build = StudioBuildSchema.parse(raw.build);
      const mount = PlayMountConfigSchema.parse(raw.mount);
      if (typeof raw.url !== "string" || typeof raw.expiresAt !== "string") {
        throw new StudioTransportError("Preview response is missing url or expiresAt", {
          code: "PREVIEW_REVOKED",
          status: 502,
        });
      }
      return { build, mount, url: raw.url, expiresAt: raw.expiresAt };
    },

    async revoke(mountId: string, generation: number): Promise<void> {
      await requestJson(`${apiPrefix}/previews/${encodeURIComponent(mountId)}/${generation}`, { method: "DELETE" });
    },

    async capture(frame: StudioFrameCapture, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
      const checked = StudioFrameCaptureSchema.parse(frame);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      await requestJson(`${apiPrefix}/captures`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ frame: checked, bytes: btoa(binary) }),
        signal,
      });
    },

    async diagnose(receipt: StudioDiagnosticReceipt, signal: AbortSignal): Promise<void> {
      const checked = StudioDiagnosticReceiptSchema.parse(receipt);
      await requestJson(`${apiPrefix}/diagnostics`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(checked),
        signal,
      });
    },

    fetchProgressSnapshot,

    async fetchRemixProvenance(releaseId: string, signal: AbortSignal): Promise<RemixProvenanceInfo | null> {
      // Strictly read-only GET request: never mutates state or charges credits.
      const raw = await requestJson(`${playApiPrefix}/releases/${encodeURIComponent(releaseId)}/remix`, {
        method: "GET",
        signal,
      });
      const parsed = RemixProvenanceSchema.safeParse(raw);
      if (!parsed.success || parsed.data.releaseId !== releaseId) return null;
      const { coreAction, attribution, sourceReleaseId, ...provenance } = parsed.data;
      return {
        ...provenance,
        ...(attribution ? { attribution } : {}),
        ...(sourceReleaseId ? { sourceReleaseId } : {}),
        contextualPromptStarter: `Keep ${provenance.title}'s core ${coreAction.toLowerCase()} loop and add a timed bonus challenge.`,
      };
    },
  };
}
