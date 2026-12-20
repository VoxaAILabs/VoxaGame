export declare const HOST_CORE_SHARD_ENV_VAR: "PRESSMAKE_HOST_CORE_SHARD_GROUPS";
export declare const HOST_CORE_SHARD_COUNT: 4;
export declare const HOST_CORE_ISOLATED_TEST_FILE: "packages/studio-host/src/studio-host.test.ts";
export declare const HOST_CORE_ISOLATED_SHARD_INDEX: 2;
export declare const HOST_CORE_FALLBACK_SHARD_INDEX: 4;

export type HostCoreShardIndex = 1 | 2 | 3 | 4;
export type HostCoreShardGroups = Readonly<Record<HostCoreShardIndex, readonly string[]>>;

export declare const HOST_CORE_EXCLUDED_TEST_FILES: readonly string[];
export declare const HOST_CORE_SHARD_GROUPS: HostCoreShardGroups;

export interface HostCoreShardSpec {
  index: HostCoreShardIndex;
  count: 4;
}

export interface HostCoreShardResolution {
  path: string;
  shard: HostCoreShardIndex;
  uncalibrated: boolean;
}

export interface ResolveHostCoreShardOptions {
  repoRoot?: string | undefined;
  groups?: HostCoreShardGroups | undefined;
}

export interface PartitionHostCoreSpecsOptions<T> {
  shardIndex: number;
  shardCount: number;
  repoRoot?: string | undefined;
  getPath?: ((spec: T) => string) | undefined;
  groups?: HostCoreShardGroups | undefined;
  allowExcludedIsolatedFile?: boolean | undefined;
  warn?: ((message: string) => void) | undefined;
}

export interface PartitionHostCoreSpecsResult<T> {
  selected: T[];
  buckets: Map<HostCoreShardIndex, T[]>;
  uncalibrated: string[];
  total: number;
}

export declare function isHostCoreShardGroupsEnabled(
  env?: Readonly<Record<string, string | undefined>> | undefined,
): boolean;

export declare function assertValidShardSpec(
  shard: { index: number; count: number } | null | undefined,
): HostCoreShardSpec;

export declare function parseShardCliArg(argv?: readonly string[]): HostCoreShardSpec;

export declare function normalizeHostTestPath(rawPath: string, repoRoot?: string): string;

export declare function validateHostCoreShardGroups(
  groups?: HostCoreShardGroups,
): Map<string, HostCoreShardIndex>;

export declare function resolveHostCoreShardForFile(
  rawPath: string,
  options?: ResolveHostCoreShardOptions,
): HostCoreShardResolution;

export declare function partitionHostCoreSpecs<T>(
  specs: readonly T[],
  options: PartitionHostCoreSpecsOptions<T>,
): PartitionHostCoreSpecsResult<T>;
