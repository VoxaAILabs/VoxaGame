import type {
  PlayMountConfig, StudioBuild, StudioForkRequest, StudioForkResponse, StudioJob, StudioProject, StudioRevision,
} from "@pressmake/cloud-contract";
import type {
  StudioDiagnosticReceipt, StudioFrameCapture, StudioModelChoice, StudioProgress, StudioStart,
} from "@pressmake/protocol/studio";

export interface StudioEdit {
  readonly commandId: string;
  readonly projectId: string;
  readonly baseRevision: number;
  readonly change: { kind: "prompt"; prompt: string; modelChoice?: StudioModelChoice } | { kind: "restore" | "keep"; revision: number };
}

// Per-project adapters own authentication, local file access and IPC. Closing a stream
// never cancels the job. Explicit cancellation travels as a separate command.
export interface StudioTransport {
  readonly mode: "desktop" | "cloud";
  job?(jobId:string,signal:AbortSignal):Promise<StudioJob>;
  start(input: StudioStart, signal: AbortSignal): Promise<StudioJob>;
  fork(input: StudioForkRequest, signal: AbortSignal): Promise<StudioForkResponse>;
  project(projectId: string, signal: AbortSignal): Promise<StudioProject>;
  revision(projectId: string, revision: number, signal: AbortSignal): Promise<StudioRevision>;
  edit(input: StudioEdit, signal: AbortSignal): Promise<StudioJob>;
  progress(jobId: string, afterSeq: number, signal: AbortSignal, onRetry?: (ms: number) => void): AsyncIterable<StudioProgress>;
  cancel(jobId: string, commandId: string): Promise<void>;
  preview(buildId: string, signal: AbortSignal): Promise<{
    build: StudioBuild; mount: PlayMountConfig; url: string; expiresAt: string;
  }>;
  revoke(mountId: string, generation: number): Promise<void>;
  capture(frame: StudioFrameCapture, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  diagnose(receipt: StudioDiagnosticReceipt, signal: AbortSignal): Promise<void>;
}

// Host-specific capabilities stay out of the Desktop transport contract.
export type { CloudStudioTransport } from "./runtime/cloud-transport.js";
