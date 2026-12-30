import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { configDefaults } from "vitest/config";
import { BaseSequencer, createVitest, parseCLI } from "vitest/node";
import { HOST_CORE_SHARD_ENV_VAR } from "./host-ci-groups.mjs";
import {
  PLAYTEST_CORE_SHARD_ENV_VAR,
  PLAYTEST_CORE_SHARD_GROUPS as groups,
  assertPlaytestShard,
  isPlaytestCoreShardGroupsEnabled,
  parsePlaytestShardCliArg,
  partitionPlaytestCoreSpecs,
} from "./playtest-ci-groups.mjs";

const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
const parts = [1, 2, 3, 4] as const;
const mapped = Object.values(groups).flat();
const specs = mapped.map(moduleId => ({ moduleId }));
const options = { shardIndex: 1, shardCount: 4 };
const relative = (file: string) => path.relative(process.cwd(), file).replaceAll("\\", "/");

async function discover(script: string) {
  const { filter, options: { exclude, ...cli } } = parseCLI(scripts[`test:ci:${script}`]);
  // Vitest appends CLI excludes in place. Each package command needs a fresh list.
  const ctx = await createVitest("test", {
    ...cli, exclude: [...configDefaults.exclude], cliExclude: exclude ?? [], watch: false,
  });
  try {
    expect(ctx.config.sequence.sequencer).toBe(BaseSequencer);
    const collected = await ctx.getRelevantTestSpecifications(filter);
    return collected.filter(spec => relative(spec.moduleId).startsWith("packages/playtest/"));
  } finally {
    await ctx.close();
  }
}

describe("playtest-core shard groups", () => {
  it("partitions real Vitest specs exactly once and leaves the other three package selectors disjoint", async () => {
    const core = await discover("playtest-core");
    const paths = core.map(spec => relative(spec.moduleId)).sort();
    const extra = paths.filter(file => !mapped.includes(file));
    const selected = parts.map(shardIndex => {
      const result = partitionPlaytestCoreSpecs(core, { ...options, shardIndex, repoRoot: process.cwd() });
      expect(result.uncalibrated.slice().sort()).toEqual(extra);
      return result.selected.map(spec => relative(spec.moduleId));
    });
    expect(selected.map(files => files.length)).toEqual([14, 6, 10, 19 + extra.length]);
    expect(selected[0]).toContain("packages/playtest/src/citrus-faults.browser.test.ts");
    expect(selected[1]).toContain("packages/playtest/src/citrus-progressive.browser.test.ts");
    expect(selected.flat().sort()).toEqual(paths);
    expect(new Set(selected.flat()).size).toBe(paths.length);

    const inventory = globSync("packages/playtest/src/**/*.test.ts").map(relative).sort();
    const owned = [...paths];
    for (const script of ["playtest-pilots", "mobile-shell", "workbench-cli"]) {
      const other = await discover(script);
      if (script === "workbench-cli") {
        expect(other.map(spec => relative(spec.moduleId))).toContain("packages/playtest/src/workbench-platform-publish.test.ts");
      }
      for (const spec of other) {
        owned.push(relative(spec.moduleId));
        expect(() => partitionPlaytestCoreSpecs([...core, spec], { ...options, repoRoot: process.cwd() })).toThrow(/Excluded/);
      }
    }
    expect(owned.sort()).toEqual(inventory);
  });

  it("normalizes Windows paths and warns only on the part that runs a new test", () => {
    const repoRoot = "C:\\repo";
    const added = "packages/playtest/src/voxa-play/new.browser.test.ts";
    const files = [...mapped, added].map(file => ({ moduleId: path.win32.join(repoRoot, file) }));
    const warn = vi.fn();
    const selected = parts.flatMap(shardIndex => {
      const result = partitionPlaytestCoreSpecs(files, { ...options, shardIndex, repoRoot, warn });
      expect(result.uncalibrated).toEqual([added]);
      expect(result.selected.includes(files.at(-1)!)).toBe(shardIndex === 4);
      return result.selected;
    });
    expect(selected).toEqual(files);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(added));
  });

  it("rejects missing files, duplicate collection or assignment, and empty groups even on another part", () => {
    expect(() => partitionPlaytestCoreSpecs(specs.slice(0, -1), options)).toThrow(/Missing mapped/);
    const alias = { moduleId: mapped[0]!.replaceAll("/", "\\") };
    expect(() => partitionPlaytestCoreSpecs([...specs, alias], options)).toThrow(/Duplicate collected/);
    expect(() => partitionPlaytestCoreSpecs(specs, {
      ...options, groups: { ...groups, 3: [...groups[3], groups[1][0]!] },
    })).toThrow(/Duplicate .*assignment/);
    expect(() => partitionPlaytestCoreSpecs(specs, { ...options, groups: { ...groups, 4: [] } })).toThrow(/Empty/);
    expect(() => partitionPlaytestCoreSpecs(specs, { ...options, shardIndex: 5 })).toThrow(/Invalid/);
    expect(() => partitionPlaytestCoreSpecs(specs, { ...options, shardCount: 3 })).toThrow(/Invalid/);
  });

  it.each([
    "packages/studio-host/src/studio-host.test.ts",
    "packages/playtest/../other/src/runner.test.ts",
    "packages/playtest/src/runner.ts",
    "C:/other/packages/playtest/src/new.test.ts",
    "D:/repo/packages/playtest/src/new.test.ts",
    "../packages/playtest/src/new.test.ts",
  ])("rejects foreign spec %s", moduleId => {
    expect(() => partitionPlaytestCoreSpecs([...specs, { moduleId }], { ...options, repoRoot: "C:/repo" }))
      .toThrow(/Out-of-scope/);
  });

  it("requires explicit opt-in and one valid CLI part matching the resolved Vitest shard", () => {
    for (const flag of [undefined, "", "0"]) {
      expect(isPlaytestCoreShardGroupsEnabled({ [PLAYTEST_CORE_SHARD_ENV_VAR]: flag })).toBe(false);
    }
    expect(isPlaytestCoreShardGroupsEnabled({ [PLAYTEST_CORE_SHARD_ENV_VAR]: "1" })).toBe(true);
    expect(() => isPlaytestCoreShardGroupsEnabled({ [PLAYTEST_CORE_SHARD_ENV_VAR]: "yes" })).toThrow(/Invalid/);
    for (const args of [
      [], ["--shard"], ["--", "--shard=2/4"], ["--shard=1/4", "--shard=2/4"],
      ["--shard=2/3"], ["--shard=0/4"], ["--shard=5/4"], ["--shard=1.5/4"],
    ]) expect(() => parsePlaytestShardCliArg(args)).toThrow(/shard/);
    const cli = parsePlaytestShardCliArg(["--shard", "2/4"]);
    expect(cli).toEqual({ index: 2, count: 4 });
    expect(() => assertPlaytestShard(undefined, cli)).toThrow(/Invalid/);
    expect(() => assertPlaytestShard({ index: 3, count: 4 }, cli)).toThrow(/mismatch/);
  });

  it("uses the playtest sequencer in the real CLI and rejects mixed or missing selectors", () => {
    const { filter, options: { exclude } } = parseCLI(scripts["test:ci:playtest-core"]);
    const list = (args: string[], host = "") => spawnSync(process.execPath, [
      path.resolve("node_modules/vitest/vitest.mjs"), "list", ...filter,
      ...exclude!.flatMap(file => ["--exclude", file]), "--json", ...args,
    ], {
      encoding: "utf8",
      env: { ...process.env, [PLAYTEST_CORE_SHARD_ENV_VAR]: "1", [HOST_CORE_SHARD_ENV_VAR]: host },
    });
    const mixed = list(["--shard=2/4"], "1");
    expect(mixed.status).not.toBe(0);
    expect(mixed.stderr).toContain("Cannot combine host-core and playtest-core");
    const missing = list([]);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("requires exactly one explicit --shard");

    const result = list(["--shard=2/4"]);
    expect(result.status, result.stderr).toBe(0);
    const tests = JSON.parse(result.stdout) as { file: string; name: string }[];
    const files = tests.map(test => relative(test.file));
    expect([...new Set(files)].sort()).toEqual([...groups[2]].sort());
    expect(files.filter(file => file.endsWith("/citrus-progressive.browser.test.ts"))).toHaveLength(5);
  }, 60_000);
});
