import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification, type Vitest } from "vitest/node";
import {
  HOST_CORE_SHARD_ENV_VAR,
  assertValidShardSpec,
  isHostCoreShardGroupsEnabled,
  parseShardCliArg,
  partitionHostCoreSpecs,
  type HostCoreShardSpec,
} from "./.github/scripts/host-ci-groups.mjs";
import {
  assertPlaytestShard,
  isPlaytestCoreShardGroupsEnabled,
  parsePlaytestShardCliArg,
  partitionPlaytestCoreSpecs,
  type PlaytestShard,
} from "./.github/scripts/playtest-ci-groups.mjs";

const isCi = Boolean(process.env.CI);
const isWindowsCi = isCi && process.platform === "win32";
const envMaxWorkers = Number(process.env.PRESSMAKE_VITEST_MAX_WORKERS);
// Cap concurrent workers so multiple headless Chromium/WebGL suites do not starve
// frame rendering on CI VMs or multi-core local runs (e.g. studio-host visual gates).
const maxWorkers =
  Number.isInteger(envMaxWorkers) && envMaxWorkers > 0
    ? envMaxWorkers
    : isWindowsCi
      ? 1
      : isCi
        ? 2
        : 4;

const useHostCoreShardGroups = isHostCoreShardGroupsEnabled(process.env);
const usePlaytestCoreShardGroups = isPlaytestCoreShardGroupsEnabled(process.env);
if (useHostCoreShardGroups && usePlaytestCoreShardGroups) {
  throw new Error("Cannot combine host-core and playtest-core shard groups.");
}

function createPlaytestCoreGroupSequencer(expected: PlaytestShard) {
  return class PlaytestCoreGroupSequencer extends BaseSequencer {
    constructor(ctx: Vitest) {
      super(ctx);
      assertPlaytestShard(ctx.config.shard, expected);
    }

    override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
      const { index, count } = assertPlaytestShard(this.ctx.config.shard, expected);
      return partitionPlaytestCoreSpecs(files, {
        shardIndex: index,
        shardCount: count,
        repoRoot: this.ctx.config.root,
      }).selected;
    }
  };
}

function createHostCoreGroupSequencer(expectedShard: HostCoreShardSpec) {
  return class HostCoreGroupSequencer extends BaseSequencer {
    constructor(ctx: Vitest) {
      super(ctx);
      this.assertConfiguredShard();
    }

    private assertConfiguredShard(): HostCoreShardSpec {
      const configured = this.ctx.config.shard;
      if (!configured) {
        throw new Error(
          `${HOST_CORE_SHARD_ENV_VAR}=1 requires Vitest --shard=${expectedShard.index}/${expectedShard.count}, but ctx.config.shard is unset.`,
        );
      }
      const validated = assertValidShardSpec(configured);
      if (validated.index !== expectedShard.index || validated.count !== expectedShard.count) {
        throw new Error(
          `${HOST_CORE_SHARD_ENV_VAR}=1 mismatch: CLI requested --shard=${expectedShard.index}/${expectedShard.count}, but Vitest resolved ${validated.index}/${validated.count}.`,
        );
      }
      return validated;
    }

    override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
      const shard = this.assertConfiguredShard();
      const { selected } = partitionHostCoreSpecs(files, {
        shardIndex: shard.index,
        shardCount: shard.count,
        repoRoot: this.ctx.config.root,
        getPath: (spec) => spec.moduleId,
      });
      return selected;
    }

    override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
      this.assertConfiguredShard();
      return super.sort(files);
    }
  };
}

const sequencer = useHostCoreShardGroups
  ? createHostCoreGroupSequencer(parseShardCliArg())
  : usePlaytestCoreShardGroups
    ? createPlaytestCoreGroupSequencer(parsePlaytestShardCliArg())
    : undefined;

export default defineConfig({
  test: {
    include: [
      "packages/**/*.test.ts",
      "apps/**/*.test.ts",
      "cli/**/*.test.ts",
      "evals/**/*.test.ts",
      ".github/scripts/**/*.test.ts",
    ],
    environment: "node",
    testTimeout: 30_000,
    maxWorkers,
    // Prevent concurrent headless Chromium browsers from starving 2-core software-rendered Windows CI VMs
    ...(isWindowsCi ? { fileParallelism: false, hookTimeout: 30_000 } : {}),
    ...(sequencer ? { sequence: { sequencer } } : {}),
  },
});
