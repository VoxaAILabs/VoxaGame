import type { EngineId, PlatformBudget, PlatformConfig, PlatformIssue, PublishTarget } from "@pressmake/protocol";

export type PlatformFiles = ReadonlyMap<string, Buffer>;
export interface PlatformAdapterInput {
  readonly entries: PlatformFiles;
  readonly engineId: EngineId;
  readonly entry: string;
  readonly revision: number;
  readonly artifactDigestHex: string;
  readonly config: Readonly<PlatformConfig>;
  readonly signal: AbortSignal;
}
export interface PlatformAssessment {
  readonly issues: readonly PlatformIssue[];
  readonly budgets: readonly PlatformBudget[];
}
export interface PlatformMaterialization {
  readonly files: PlatformFiles;
  readonly issues: readonly PlatformIssue[];
}
type MaybePromise<T> = T | Promise<T>;

/** Compiled-in pure transforms only. No workspace, process, network or tool access.
 * The host provides isolated copy-on-read bytes. Every release includes game.zip.
 * Increment version whenever behavior or output can change for identical inputs. */
export interface PlatformExportAdapter {
  readonly id: PublishTarget;
  readonly version: string;
  supports(engineId: EngineId): boolean;
  plan(input: PlatformAdapterInput): MaybePromise<PlatformAssessment>;
  materialize(input: PlatformAdapterInput): MaybePromise<PlatformMaterialization>;
  verify(input: PlatformAdapterInput, files: PlatformFiles): MaybePromise<readonly PlatformIssue[]>;
}
