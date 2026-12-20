import {
  PlayMountConfigSchema,
  StudioBuildSchema,
  StudioForkRequestSchema,
  StudioForkResponseSchema,
  StudioJobSchema,
  StudioProjectSchema,
  StudioRevisionSchema,
  type PlayMountConfig,
  type StudioBuild,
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

/**
 * Native Desktop IPC delegate wrapped directly by `createDesktopStudioTransport`.
 * Preserves local Electron IPC / StudioHost transport without converting desktop calls into HTTP.
 */
export interface DesktopStudioIpcBridge {
  start(input: StudioStart): Promise<StudioJob>;
  fork(input: StudioForkRequest): Promise<StudioForkResponse>;
  project(projectId: string): Promise<StudioProject>;
  revision(projectId: string, revision: number): Promise<StudioRevision>;
  edit(input: StudioEdit): Promise<StudioJob>;
  subscribeProgress(
    jobId: string,
    afterSeq: number,
    onProgress: (message: StudioProgress) => void,
    onEnd: (error?: Error) => void,
  ): () => void;
  cancel(jobId: string, commandId: string): Promise<void>;
  preview(buildId: string): Promise<{
    build: StudioBuild;
    mount: PlayMountConfig;
    url: string;
    expiresAt: string;
  }>;
  revoke(mountId: string, generation: number): Promise<void>;
  capture(frame: StudioFrameCapture, bytes: Uint8Array): Promise<void>;
  diagnose(receipt: StudioDiagnosticReceipt): Promise<void>;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException("Studio desktop operation aborted", "AbortError");
  }
}

export function createDesktopStudioTransport(ipc: DesktopStudioIpcBridge): StudioTransport {
  return {
    mode: "desktop",

    async start(input: StudioStart, signal: AbortSignal): Promise<StudioJob> {
      throwIfAborted(signal);
      const checked = StudioStartSchema.parse(input);
      return StudioJobSchema.parse(await ipc.start(checked));
    },

    async fork(input: StudioForkRequest, signal: AbortSignal): Promise<StudioForkResponse> {
      throwIfAborted(signal);
      const checked = StudioForkRequestSchema.parse(input);
      return StudioForkResponseSchema.parse(await ipc.fork(checked));
    },

    async project(projectId: string, signal: AbortSignal): Promise<StudioProject> {
      throwIfAborted(signal);
      return StudioProjectSchema.parse(await ipc.project(projectId));
    },

    async revision(projectId: string, revision: number, signal: AbortSignal): Promise<StudioRevision> {
      throwIfAborted(signal);
      return StudioRevisionSchema.parse(await ipc.revision(projectId, revision));
    },

    async edit(input: StudioEdit, signal: AbortSignal): Promise<StudioJob> {
      throwIfAborted(signal);
      return StudioJobSchema.parse(await ipc.edit(input));
    },

    async *progress(jobId: string, afterSeq: number, signal: AbortSignal): AsyncIterable<StudioProgress> {
      if (signal.aborted) return;
      const queue: StudioProgress[] = [];
      let ended = false;
      let streamError: Error | null = null;
      let wake: (() => void) | null = null;

      const notify = () => {
        const resolver = wake;
        wake = null;
        resolver?.();
      };

      const unsubscribe = ipc.subscribeProgress(
        jobId,
        afterSeq,
        (rawMessage) => {
          const parsed = StudioProgressSchema.safeParse(rawMessage);
          if (!parsed.success) return;
          queue.push(parsed.data);
          notify();
        },
        (error) => {
          ended = true;
          streamError = error ?? null;
          notify();
        },
      );

      // Disconnecting the IPC listener on abort NEVER calls `ipc.cancel`.
      const onAbort = () => {
        ended = true;
        unsubscribe();
        notify();
      };
      signal.addEventListener("abort", onAbort, { once: true });

      try {
        while (true) {
          while (queue.length > 0) {
            const next = queue.shift()!;
            if (signal.aborted) return;
            yield next;
          }
          if (streamError) throw streamError;
          if (ended || signal.aborted) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        unsubscribe();
      }
    },

    async cancel(jobId: string, commandId: string): Promise<void> {
      await ipc.cancel(jobId, commandId);
    },

    async preview(buildId: string, signal: AbortSignal): Promise<{
      build: StudioBuild;
      mount: PlayMountConfig;
      url: string;
      expiresAt: string;
    }> {
      throwIfAborted(signal);
      const raw = await ipc.preview(buildId);
      return {
        build: StudioBuildSchema.parse(raw.build),
        mount: PlayMountConfigSchema.parse(raw.mount),
        url: raw.url,
        expiresAt: raw.expiresAt,
      };
    },

    async revoke(mountId: string, generation: number): Promise<void> {
      await ipc.revoke(mountId, generation);
    },

    async capture(frame: StudioFrameCapture, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
      throwIfAborted(signal);
      const checked = StudioFrameCaptureSchema.parse(frame);
      await ipc.capture(checked, bytes);
    },

    async diagnose(receipt: StudioDiagnosticReceipt, signal: AbortSignal): Promise<void> {
      throwIfAborted(signal);
      const checked = StudioDiagnosticReceiptSchema.parse(receipt);
      await ipc.diagnose(checked);
    },
  };
}
