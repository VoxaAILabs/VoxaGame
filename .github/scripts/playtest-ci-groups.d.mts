export declare const PLAYTEST_CORE_SHARD_ENV_VAR: "PRESSMAKE_PLAYTEST_CORE_SHARD_GROUPS";
export declare const PLAYTEST_CORE_SHARD_COUNT: 4;
export declare const PLAYTEST_MOBILE_SHELL_TEST_FILE: string;
export declare function isPlaytestPilotTest(file: string): boolean;

export type PlaytestCorePart = 1 | 2 | 3 | 4;
export type PlaytestCoreGroups = Readonly<Record<PlaytestCorePart, readonly string[]>>;
export declare const PLAYTEST_CORE_SHARD_GROUPS: PlaytestCoreGroups;

export interface PlaytestShard {
  index: PlaytestCorePart;
  count: 4;
}

export declare function isPlaytestCoreShardGroupsEnabled(env?: Readonly<Record<string, string | undefined>>): boolean;
export declare function parsePlaytestShardCliArg(argv?: readonly string[]): PlaytestShard;
export declare function assertPlaytestShard(
  shard: { index: number; count: number } | undefined | null,
  expected?: PlaytestShard,
): PlaytestShard;

export declare function partitionPlaytestCoreSpecs<T extends { moduleId: string }>(
  specs: readonly T[],
  options: {
    shardIndex: number;
    shardCount: number;
    repoRoot?: string;
    groups?: PlaytestCoreGroups;
    warn?: (message: string) => void;
  },
): { selected: T[]; buckets: Map<PlaytestCorePart, T[]>; uncalibrated: string[] };
