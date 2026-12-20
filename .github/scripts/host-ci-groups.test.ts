import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configDefaults } from "vitest/config";
import { createVitest } from "vitest/node";
import {
  HOST_CORE_EXCLUDED_TEST_FILES,
  HOST_CORE_FALLBACK_SHARD_INDEX,
  HOST_CORE_ISOLATED_SHARD_INDEX,
  HOST_CORE_ISOLATED_TEST_FILE,
  HOST_CORE_SHARD_COUNT,
  HOST_CORE_SHARD_ENV_VAR,
  HOST_CORE_SHARD_GROUPS,
  assertValidShardSpec,
  isHostCoreShardGroupsEnabled,
  normalizeHostTestPath,
  parseShardCliArg,
  partitionHostCoreSpecs,
  resolveHostCoreShardForFile,
  validateHostCoreShardGroups,
  type HostCoreShardGroups,
  type HostCoreShardIndex,
} from "./host-ci-groups.mjs";

const REPO_ROOT = process.cwd();
const VITEST_BIN = path.resolve(REPO_ROOT, "node_modules/vitest/vitest.mjs");
const tempDirs: string[] = [];

function runVitestCli(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [VITEST_BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function listStudioHostTestsOnDisk(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listStudioHostTestsOnDisk(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      results.push(path.relative(REPO_ROOT, fullPath).replaceAll("\\", "/"));
    }
  }
  return results.sort();
}

function getHostCoreExcludeArgsFromPackageJson(): string[] {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const script = String(pkg.scripts?.["test:ci:host-core"] ?? "");
  const matches = [...script.matchAll(/--exclude\s+"([^"]+)"/g)].map((m) => m[1]!);
  return matches;
}

const SYNTHETIC_GROUPS: HostCoreShardGroups = {
  1: ["packages/studio-host/src/a.test.ts"],
  2: [
    "packages/studio-host/src/b.test.ts",
    HOST_CORE_ISOLATED_TEST_FILE,
  ],
  3: ["packages/studio-host/src/c.test.ts"],
  4: ["packages/studio-host/src/d.test.ts"],
};

describe("host-ci-groups", () => {
  it("matches every studio-host test file on disk with zero omissions, duplicates, or excluded overlap", () => {
    const pkgExcludes = getHostCoreExcludeArgsFromPackageJson();
    expect(pkgExcludes).toEqual([...HOST_CORE_EXCLUDED_TEST_FILES]);

    const diskFiles = listStudioHostTestsOnDisk(path.join(REPO_ROOT, "packages/studio-host"));
    const excludedSet = new Set(HOST_CORE_EXCLUDED_TEST_FILES);
    const expectedHostCoreFiles = diskFiles.filter((file) => !excludedSet.has(file)).sort();

    const fileToShard = validateHostCoreShardGroups(HOST_CORE_SHARD_GROUPS);
    const mappedFiles = [...fileToShard.keys()].sort();

    // Frozen paths must still exist. New tests run on shard 4 until calibrated.
    const uncalibrated = expectedHostCoreFiles.filter((file) => !fileToShard.has(file));
    const partition = partitionHostCoreSpecs(expectedHostCoreFiles, {
      shardIndex: 4, shardCount: 4, excludeIsolatedFile: false,
    });
    expect(partition.uncalibrated).toEqual(uncalibrated);
    expect([...partition.buckets.values()].flat().sort()).toEqual(expectedHostCoreFiles);
    expect(partition.selected.sort()).toEqual([...HOST_CORE_SHARD_GROUPS[4], ...uncalibrated].sort());
    expect([...mappedFiles, ...uncalibrated].sort()).toEqual(expectedHostCoreFiles);
    expect(mappedFiles.length).toBe(110);
    expect(HOST_CORE_SHARD_GROUPS[1].length).toBe(1);
    expect(HOST_CORE_SHARD_GROUPS[2].length).toBe(38);
    expect(HOST_CORE_SHARD_GROUPS[3].length).toBe(34);
    expect(HOST_CORE_SHARD_GROUPS[4].length).toBe(37);

    // Every excluded file must exist on disk and must never appear in host-core groups.
    for (const excluded of HOST_CORE_EXCLUDED_TEST_FILES) {
      expect(diskFiles).toContain(excluded);
      expect(fileToShard.has(excluded)).toBe(false);
    }

    // All 8 real-browser host tests including isolated studio-host.test.ts belong to shard 2.
    const realBrowserHostTests = [
      "packages/studio-host/src/m8-offline.test.ts",
      "packages/studio-host/src/play-session-host.test.ts",
      "packages/studio-host/src/share/lan-feedback-e2e.test.ts",
      "packages/studio-host/src/single-file-export.test.ts",
      HOST_CORE_ISOLATED_TEST_FILE,
      "packages/studio-host/src/verification/browser-verification-adapter.test.ts",
      "packages/studio-host/src/verification/host-verification-bridge.test.ts",
      "packages/studio-host/src/zip-import-map.test.ts",
    ];
    for (const browserTest of realBrowserHostTests) {
      expect(fileToShard.get(browserTest), browserTest).toBe(HOST_CORE_ISOLATED_SHARD_INDEX);
    }

    expect(fileToShard.get("packages/studio-host/src/wave3e-production-wiring.test.ts")).toBe(1);
    expect(fileToShard.get("packages/studio-host/src/verification/action-frames-coverage.test.ts")).toBe(4);
  });

  it("normalizes POSIX and Windows paths accurately without stripping foreign roots", () => {
    expect(
      normalizeHostTestPath("packages/studio-host/src/m7-workshop.test.ts"),
    ).toBe("packages/studio-host/src/m7-workshop.test.ts");
    expect(
      normalizeHostTestPath(".\\packages\\studio-host\\src\\m7-workshop.test.ts"),
    ).toBe("packages/studio-host/src/m7-workshop.test.ts");
    expect(
      normalizeHostTestPath(
        "C:\\actions-runner\\_work\\VoxaGame\\VoxaGame\\packages\\studio-host\\src\\host\\turn-restore.test.ts",
        "C:\\actions-runner\\_work\\VoxaGame\\VoxaGame",
      ),
    ).toBe("packages/studio-host/src/host/turn-restore.test.ts");
    expect(
      normalizeHostTestPath(
        "d:/a/VoxaGame/VoxaGame/packages/studio-host/src/host/turn-restore.test.ts",
        "D:\\a\\VoxaGame\\VoxaGame\\",
      ),
    ).toBe("packages/studio-host/src/host/turn-restore.test.ts");
    expect(
      normalizeHostTestPath(
        "/Users/runner/repo/packages/studio-host/src/rpc.test.ts",
        "/Users/runner/repo",
      ),
    ).toBe("packages/studio-host/src/rpc.test.ts");
    const root = "D:\\a\\repo";
    const file = "packages/studio-host/src/rpc.test.ts";
    for (const outside of ["C:/a/repo/", "D:/a/repo2/", "D:/a/repo/../other/", "D:"]) {
      expect(() => resolveHostCoreShardForFile(outside + file, { repoRoot: root })).toThrow(/Out-of-scope/);
    }
    expect(normalizeHostTestPath("d:/a/repo/./" + file, root)).toBe(file);
    expect(normalizeHostTestPath("//server/share/repo/" + file, "\\\\server\\share\\repo")).toBe(file);
    // Sibling path with matching prefix must NOT be stripped.
    expect(
      normalizeHostTestPath(
        "/Users/runner/repo-other/packages/studio-host/src/rpc.test.ts",
        "/Users/runner/repo",
      ),
    ).toBe("/Users/runner/repo-other/packages/studio-host/src/rpc.test.ts");
    // Traversal outside packages/studio-host collapses cleanly so scope guard rejects it.
    expect(
      normalizeHostTestPath("packages/studio-host/src/../../playtest/src/runner.test.ts"),
    ).toBe("packages/playtest/src/runner.test.ts");
    expect(() => normalizeHostTestPath("")).toThrow(/must not be empty/);
  });

  it("validates environment flag and CLI --shard parsing strictly", () => {
    expect(isHostCoreShardGroupsEnabled({})).toBe(false);
    expect(isHostCoreShardGroupsEnabled({ [HOST_CORE_SHARD_ENV_VAR]: "" })).toBe(false);
    expect(isHostCoreShardGroupsEnabled({ [HOST_CORE_SHARD_ENV_VAR]: "0" })).toBe(false);
    expect(isHostCoreShardGroupsEnabled({ [HOST_CORE_SHARD_ENV_VAR]: "1" })).toBe(true);
    expect(() => isHostCoreShardGroupsEnabled({ [HOST_CORE_SHARD_ENV_VAR]: "true" })).toThrow(/Invalid/);
    expect(() => isHostCoreShardGroupsEnabled({ [HOST_CORE_SHARD_ENV_VAR]: "2" })).toThrow(/Invalid/);

    expect(parseShardCliArg(["node", "vitest", "run", "--shard=1/4"])).toEqual({ index: 1, count: 4 });
    expect(parseShardCliArg(["node", "vitest", "run", "--shard", "4/4"])).toEqual({ index: 4, count: 4 });
    expect(() => parseShardCliArg(["node", "vitest", "run"])).toThrow(/requires an explicit --shard/);
    // Options after standalone `--` are ignored by Vitest CLI and must be rejected.
    expect(() => parseShardCliArg(["node", "vitest", "run", "--", "--shard=1/4"])).toThrow(/requires an explicit --shard/);
    expect(() => parseShardCliArg(["node", "vitest", "run", "--shard=1/3"])).toThrow(/Invalid host-core shard count/);
    expect(() => parseShardCliArg(["node", "vitest", "run", "--shard=0/4"])).toThrow(/Invalid --shard value/);
    expect(() => parseShardCliArg(["node", "vitest", "run", "--shard=5/4"])).toThrow(/Invalid host-core shard index/);
    expect(() => parseShardCliArg(["node", "vitest", "run", "--shard=1/4", "--shard=2/4"])).toThrow(/multiple --shard/);
    expect(() => parseShardCliArg(["node", "vitest", "run", "--shard"])).toThrow(/requires a value/);
    expect(() => assertValidShardSpec(null)).toThrow(/Missing shard/);
  });

  it("rejects malformed shard group tables (duplicates, empty shards, excluded/out-of-scope paths, bad keys)", () => {
    expect(() =>
      validateHostCoreShardGroups({
        ...SYNTHETIC_GROUPS,
        3: [],
      }),
    ).toThrow(/non-empty array/);

    expect(() =>
      validateHostCoreShardGroups({
        ...SYNTHETIC_GROUPS,
        4: [...SYNTHETIC_GROUPS[4], "packages/studio-host/src/a.test.ts"],
      }),
    ).toThrow(/Duplicate host-core test path/);

    expect(() =>
      validateHostCoreShardGroups({
        ...SYNTHETIC_GROUPS,
        4: [...SYNTHETIC_GROUPS[4], HOST_CORE_EXCLUDED_TEST_FILES[0]!],
      }),
    ).toThrow(/must not include excluded test/);

    expect(() =>
      validateHostCoreShardGroups({
        ...SYNTHETIC_GROUPS,
        4: [...SYNTHETIC_GROUPS[4], "packages/playtest/src/runner.test.ts"],
      }),
    ).toThrow(/out-of-scope/);

    expect(() =>
      validateHostCoreShardGroups({
        ...SYNTHETIC_GROUPS,
        4: ["packages\\studio-host\\src\\d.test.ts"],
      }),
    ).toThrow(/non-canonical/);

    expect(() =>
      validateHostCoreShardGroups({
        1: [HOST_CORE_ISOLATED_TEST_FILE],
        2: ["packages/studio-host/src/b.test.ts"],
        3: ["packages/studio-host/src/c.test.ts"],
        4: ["packages/studio-host/src/d.test.ts"],
      }),
    ).toThrow(/Isolated test/);

    expect(() =>
      validateHostCoreShardGroups({
        1: SYNTHETIC_GROUPS[1],
        2: SYNTHETIC_GROUPS[2],
        3: SYNTHETIC_GROUPS[3],
      } as unknown as HostCoreShardGroups),
    ).toThrow(/exact keys/);
  });

  it("partitions the full 109 main-step host-core files + isolated studio-host.test.ts cleanly across 4 shards", () => {
    const all110 = (Object.values(HOST_CORE_SHARD_GROUPS) as readonly (readonly string[])[]).flat();
    const mainStep109 = all110.filter((file) => file !== HOST_CORE_ISOLATED_TEST_FILE);

    const winRoot = "D:\\a\\VoxaGame\\VoxaGame";
    const winSpecs = mainStep109.map((rel) => ({
      moduleId: `${winRoot}\\${rel.replaceAll("/", "\\")}`,
      rel,
    }));

    const selectedByShard = new Map<HostCoreShardIndex, string[]>();
    const warnings: string[] = [];
    for (const shardIndex of [1, 2, 3, 4] as const) {
      const result = partitionHostCoreSpecs(winSpecs, {
        shardIndex,
        shardCount: HOST_CORE_SHARD_COUNT,
        repoRoot: winRoot,
        getPath: (spec) => spec.moduleId,
        warn: (msg) => warnings.push(msg),
      });
      selectedByShard.set(
        shardIndex,
        result.selected.map((spec) => spec.rel),
      );
      expect(result.uncalibrated).toEqual([]);
    }

    expect(warnings).toEqual([]);
    expect(selectedByShard.get(1)?.length).toBe(1);
    expect(selectedByShard.get(2)?.length).toBe(37);
    expect(selectedByShard.get(3)?.length).toBe(34);
    expect(selectedByShard.get(4)?.length).toBe(37);

    const union = [
      ...(selectedByShard.get(1) ?? []),
      ...(selectedByShard.get(2) ?? []),
      ...(selectedByShard.get(3) ?? []),
      ...(selectedByShard.get(4) ?? []),
      HOST_CORE_ISOLATED_TEST_FILE,
    ].sort();
    expect(union).toEqual([...all110].sort());
    expect(new Set(union).size).toBe(110);
  });

  it("routes newly added uncalibrated studio-host tests to shard 4 with a calibration warning", () => {
    const newFile = "packages/studio-host/src/future-uncalibrated-gate.test.ts";
    const resolved = resolveHostCoreShardForFile(newFile);
    expect(resolved).toEqual({
      path: newFile,
      shard: HOST_CORE_FALLBACK_SHARD_INDEX,
      uncalibrated: true,
    });

    const warnings: string[] = [];
    const specs = [
      "packages/studio-host/src/a.test.ts",
      "packages/studio-host/src/b.test.ts",
      "packages/studio-host/src/c.test.ts",
      "packages/studio-host/src/d.test.ts",
      newFile,
    ];
    const shard4 = partitionHostCoreSpecs(specs, {
      shardIndex: 4,
      shardCount: 4,
      groups: SYNTHETIC_GROUPS,
      warn: (msg) => warnings.push(msg),
    });
    expect(shard4.selected).toEqual(["packages/studio-host/src/d.test.ts", newFile]);
    expect(shard4.uncalibrated).toEqual([newFile]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(newFile);
    expect(warnings[0]).toContain("shard 4/4");
  });

  it("fails loudly on missing/renamed mapped files, duplicates, excluded files, out-of-scope files, and empty shards", () => {
    // Renamed / missing mapped file
    expect(() =>
      partitionHostCoreSpecs(
        [
          "packages/studio-host/src/a.test.ts",
          "packages/studio-host/src/b.test.ts",
          "packages/studio-host/src/c-renamed.test.ts",
          "packages/studio-host/src/d.test.ts",
        ],
        { shardIndex: 3, shardCount: 4, groups: SYNTHETIC_GROUPS },
      ),
    ).toThrow(/missing 1 mapped test file\(s\): packages\/studio-host\/src\/c\.test\.ts/);

    expect(() => partitionHostCoreSpecs(Object.values(SYNTHETIC_GROUPS).flat(), {
      shardIndex: 2, shardCount: 4, groups: SYNTHETIC_GROUPS,
    })).toThrow(/must --exclude/);

    // Duplicate collected spec
    expect(() =>
      partitionHostCoreSpecs(
        [
          "packages/studio-host/src/a.test.ts",
          "packages/studio-host/src/a.test.ts",
          "packages/studio-host/src/b.test.ts",
          "packages/studio-host/src/c.test.ts",
          "packages/studio-host/src/d.test.ts",
        ],
        { shardIndex: 1, shardCount: 4, groups: SYNTHETIC_GROUPS },
      ),
    ).toThrow(/Duplicate collected host-core test spec/);

    // Excluded file leaked into host-core
    expect(() =>
      partitionHostCoreSpecs(
        [
          "packages/studio-host/src/a.test.ts",
          "packages/studio-host/src/b.test.ts",
          "packages/studio-host/src/c.test.ts",
          "packages/studio-host/src/d.test.ts",
          HOST_CORE_EXCLUDED_TEST_FILES[0]!,
        ],
        { shardIndex: 1, shardCount: 4, groups: SYNTHETIC_GROUPS },
      ),
    ).toThrow(/Excluded host test/);

    // Out-of-scope file
    expect(() =>
      partitionHostCoreSpecs(
        [
          "packages/studio-host/src/a.test.ts",
          "packages/studio-host/src/b.test.ts",
          "packages/studio-host/src/c.test.ts",
          "packages/studio-host/src/d.test.ts",
          "packages/playtest/src/runner.test.ts",
        ],
        { shardIndex: 1, shardCount: 4, groups: SYNTHETIC_GROUPS },
      ),
    ).toThrow(/Out-of-scope test path/);

    // Empty shard when shard 2 only contained the excluded isolated file
    const onlyIsolatedInShard2: HostCoreShardGroups = {
      1: ["packages/studio-host/src/a.test.ts"],
      2: [HOST_CORE_ISOLATED_TEST_FILE],
      3: ["packages/studio-host/src/c.test.ts"],
      4: ["packages/studio-host/src/d.test.ts"],
    };
    expect(() =>
      partitionHostCoreSpecs(
        [
          "packages/studio-host/src/a.test.ts",
          "packages/studio-host/src/c.test.ts",
          "packages/studio-host/src/d.test.ts",
        ],
        { shardIndex: 2, shardCount: 4, groups: onlyIsolatedInShard2 },
      ),
    ).toThrow(/empty shards are forbidden/);
  });

  it("partitions real Vitest TestSpecifications for test:ci:host-core across all 4 shards + isolated studio-host.test.ts", async () => {
    const ctx = await createVitest("test", {
      watch: false,
      run: true,
      exclude: [...configDefaults.exclude, ...HOST_CORE_EXCLUDED_TEST_FILES],
    });
    try {
      const fullSpecs = await ctx.getRelevantTestSpecifications(["packages/studio-host/"]);
      const fullPaths = fullSpecs
        .map((spec) => normalizeHostTestPath(spec.moduleId, ctx.config.root))
        .sort();
      const mapping = validateHostCoreShardGroups();
      const extra = fullPaths.filter((file) => !mapping.has(file));
      const onDisk = listStudioHostTestsOnDisk(path.join(REPO_ROOT, "packages/studio-host"))
        .filter((file) => !HOST_CORE_EXCLUDED_TEST_FILES.includes(file));
      expect(fullPaths).toEqual(onDisk);
      expect(fullPaths.length).toBe(110 + extra.length);

      const mainSpecs = fullSpecs.filter(
        (spec) => normalizeHostTestPath(spec.moduleId, ctx.config.root) !== HOST_CORE_ISOLATED_TEST_FILE,
      );
      expect(mainSpecs.length).toBe(109 + extra.length);

      const shardPaths: string[] = [];
      const counts: number[] = [];
      for (const shardIndex of [1, 2, 3, 4] as const) {
        const { selected, uncalibrated } = partitionHostCoreSpecs(mainSpecs, {
          shardIndex,
          shardCount: HOST_CORE_SHARD_COUNT,
          repoRoot: ctx.config.root,
          getPath: (spec) => spec.moduleId,
        });
        expect(uncalibrated).toEqual(extra);
        counts.push(selected.length);
        shardPaths.push(
          ...selected.map((spec) => normalizeHostTestPath(spec.moduleId, ctx.config.root)),
        );
      }

      expect(counts).toEqual([1, 37, 34, 37 + extra.length]);
      const union = [...shardPaths, HOST_CORE_ISOLATED_TEST_FILE].sort();
      expect(union).toEqual(fullPaths);
      expect(new Set(union).size).toBe(fullPaths.length);
    } finally {
      await ctx.close();
    }
  });

  it("enforces --shard guard and runs custom sequencer end-to-end via real Vitest CLI", () => {
    const excludeArgs = HOST_CORE_EXCLUDED_TEST_FILES.flatMap((file) => ["--exclude", file]);
    const mainArgs = [
      "list",
      "packages/studio-host/",
      ...excludeArgs,
      "--exclude",
      HOST_CORE_ISOLATED_TEST_FILE,
    ];

    // 1. Missing --shard fails immediately when PRESSMAKE_HOST_CORE_SHARD_GROUPS=1
    const missingShard = runVitestCli(mainArgs, {
      ...process.env,
      [HOST_CORE_SHARD_ENV_VAR]: "1",
    });
    expect(missingShard.status).not.toBe(0);
    expect(`${missingShard.stdout}\n${missingShard.stderr}`).toContain("requires an explicit --shard");

    // 2. Invalid shard count (1/3) fails immediately
    const badCount = runVitestCli([...mainArgs, "--shard=1/3"], {
      ...process.env,
      [HOST_CORE_SHARD_ENV_VAR]: "1",
    });
    expect(badCount.status).not.toBe(0);
    expect(`${badCount.stdout}\n${badCount.stderr}`).toContain("Invalid host-core shard count");

    // 3. `--shard=1/4` placed after literal `--` separator fails immediately
    const afterDashDash = runVitestCli([...mainArgs, "--", "--shard=1/4"], {
      ...process.env,
      [HOST_CORE_SHARD_ENV_VAR]: "1",
    });
    expect(afterDashDash.status).not.toBe(0);
    expect(`${afterDashDash.stdout}\n${afterDashDash.stderr}`).toContain("requires an explicit --shard");

    // 4. Positive real Vitest CLI collection for shard 1/4 selects ONLY wave3e-production-wiring.test.ts
    const outDir = mkdtempSync(path.join(os.tmpdir(), "pm-host-shards-"));
    tempDirs.push(outDir);
    const jsonOut = path.join(outDir, "shard-1.json");
    const shard1 = runVitestCli([...mainArgs, "--shard=1/4", "--json", jsonOut], {
      ...process.env,
      [HOST_CORE_SHARD_ENV_VAR]: "1",
    });
    expect(shard1.status, `${shard1.stdout}\n${shard1.stderr}`).toBe(0);
    const shard1Tests = JSON.parse(readFileSync(jsonOut, "utf8")) as Array<{
      file: string;
      name: string;
    }>;
    const shard1Files = [...new Set(shard1Tests.map((t) => normalizeHostTestPath(t.file, REPO_ROOT)))];
    const waveFile = "packages/studio-host/src/wave3e-production-wiring.test.ts";
    expect(shard1Files).toEqual([waveFile]);

    // Vitest list omits skipped tests. Compare names under identical platform and
    // Seatbelt settings, including the portable environment inherited from CI.
    const cleanEnv = { ...process.env };
    delete cleanEnv[HOST_CORE_SHARD_ENV_VAR];
    const referencePath = path.join(outDir, "unsharded-wave.json");
    const reference = runVitestCli(["list", waveFile, "--json", referencePath], cleanEnv);
    expect(reference.status, `${reference.stdout}\n${reference.stderr}`).toBe(0);
    const unsharded = JSON.parse(readFileSync(referencePath, "utf8")) as typeof shard1Tests;
    expect(shard1Tests).toEqual(unsharded);
    const seatbelt = cleanEnv.PRESSMAKE_WAVE3E === "seatbelt" ||
      (cleanEnv.PRESSMAKE_WAVE3E === undefined && process.platform === "darwin");
    const names = shard1Tests.map((test) => test.name);
    expect(names.filter((name) => name.includes("[Seatbelt]"))).toHaveLength(seatbelt ? 4 : 0);
    expect(names.some((name) => name.includes("rejects unverified Blender work"))).toBe(process.platform !== "darwin");
    const platformSkips = (seatbelt ? 0 : 4) + (process.platform === "darwin" ? 1 : 0);
    expect(names.length + platformSkips).toBeGreaterThanOrEqual(102);

    // 5. Isolated studio-host.test.ts succeeds cleanly WITHOUT PRESSMAKE_HOST_CORE_SHARD_GROUPS
    const isoJsonOut = path.join(outDir, "isolated.json");
    const isolated = runVitestCli(
      ["list", "--no-file-parallelism", HOST_CORE_ISOLATED_TEST_FILE, "--json", isoJsonOut],
      cleanEnv,
    );
    expect(isolated.status, `${isolated.stdout}\n${isolated.stderr}`).toBe(0);
    const isoTests = JSON.parse(readFileSync(isoJsonOut, "utf8")) as Array<{
      file: string;
      name: string;
    }>;
    const isoFiles = [...new Set(isoTests.map((t) => normalizeHostTestPath(t.file, REPO_ROOT)))];
    expect(isoFiles).toEqual([HOST_CORE_ISOLATED_TEST_FILE]);
    expect(isoTests.length).toBeGreaterThanOrEqual(50);
  }, 60_000);
});
