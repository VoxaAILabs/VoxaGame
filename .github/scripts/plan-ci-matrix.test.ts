import { execFileSync, spawnSync } from "node:child_process";
import { globSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BaseSequencer, createVitest, parseCLI } from "vitest/node";
import {
  classifyChangedFile,
  detectChangedFilesFromGit,
  formatStepSummaryMarkdown,
  planCiMatrix,
  sharedBuildPlatforms,
} from "./plan-ci-matrix.mjs";

const tempDirs: string[] = [];
const WINDOWS_X64 = { label: "Windows x64", os: "windows-latest", platform: "windows" };
const WINDOWS_ARM64 = { label: "Windows arm64", os: "windows-11-arm", platform: "windows" };
const MACOS_ARM64 = { label: "macOS arm64", os: "macos-latest", platform: "macos" };
const LINUX_X64 = { label: "Linux x64", os: "ubuntu-latest", platform: "linux" };

function browserShard(platform: typeof WINDOWS_X64, shard: string) {
  return {
    ...platform,
    shard,
    script: `test:ci:${shard}`,
    hostPart: null,
    hostParts: null,
    displayName: `${platform.label} · ${shard}`,
    runIsolatedStudioHost: shard === "host-core",
  };
}

function windowsHostCoreShards() {
  return [1, 2, 3, 4].map((hostPart) => ({
    ...WINDOWS_X64,
    shard: "host-core",
    script: "test:ci:host-core",
    hostPart,
    hostParts: 4,
    displayName: `Windows x64 · host-core (${hostPart}/4)`,
    runIsolatedStudioHost: hostPart === 2,
  }));
}

function playtestCoreShards(platform: typeof WINDOWS_X64) {
  return [1, 2, 3, 4].map((playtestPart) => ({
    ...browserShard(platform, "playtest-core"),
    playtestPart,
    playtestParts: 4,
    displayName: `${platform.label} · playtest-core (${playtestPart}/4)`,
  }));
}

const fullPrBrowserShards = [
  ...windowsHostCoreShards(),
  ...playtestCoreShards(WINDOWS_X64),
  browserShard(WINDOWS_X64, "workbench-cli"),
  browserShard(MACOS_ARM64, "host-templates"),
  browserShard(MACOS_ARM64, "host-e2e"),
  browserShard(MACOS_ARM64, "mobile-shell"),
];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("plan-ci-matrix", () => {
  it.each([
    ["targeted", "packages/engines/three-3d/skills/three-3d-creator/SKILL.md", false],
    ["light-unit", "website/app.js", false],
    ["targeted", "apps/workbench/src/main.ts", true],
  ] as const)("splits Linux %s push units for %s without changing build consumers", (tier, file, shared) => {
    const plan = planCiMatrix({ eventName: "push", ref: "refs/heads/main", changedFiles: [file] });
    expect(plan.tier).toBe(tier);
    expect(plan.platforms).toEqual([LINUX_X64]);
    expect(plan.unit_shards).toEqual([
      { ...LINUX_X64, shard: "1/2", displayName: "Linux x64 · 1/2" },
      { ...LINUX_X64, shard: "2/2", displayName: "Linux x64 · 2/2" },
    ]);
    expect(sharedBuildPlatforms(plan)).toEqual(shared ? [LINUX_X64] : []);
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_browser_gates).toBe(shared);
    expect(plan.run_package_and_smoke).toBe(false);
  });

  it("keeps one unit per logical platform outside targeted and light pushes", () => {
    const changedFiles = ["packages/engines/three-3d/skills/three-3d-creator/SKILL.md"];
    const pr = planCiMatrix({ eventName: "pull_request", changedFiles });
    expect(pr.unit_shards).toEqual([WINDOWS_X64]);
    for (const plan of [
      planCiMatrix({ eventName: "workflow_dispatch", changedFiles }),
      planCiMatrix({ eventName: "workflow_dispatch", inputs: { run_all_platforms: true } }),
      planCiMatrix({ eventName: "schedule", changedFiles }),
      planCiMatrix({ eventName: "push", ref: "refs/tags/v1", changedFiles }),
      planCiMatrix({ eventName: "push", changedFiles: ["README.md"] }),
      planCiMatrix({ eventName: "push", changedFiles: [".github/workflows/ci.yml"] }),
    ]) expect(plan.unit_shards).toEqual(plan.platforms);
    for (const files of [null, [], ["unknown/path.xyz"]]) {
      const plan = planCiMatrix({ eventName: "push", changedFiles: files });
      expect(plan.tier).toBe("full");
      expect(plan.unit_shards).toEqual([WINDOWS_X64]);
      expect(plan.run_package_and_smoke).toBe(!files?.length);
    }
  });

  it("partitions actual unit discovery exactly once, including a new test specification", async () => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
    const { filter, options: { exclude, ...options } } = parseCLI(scripts["test:unit:vitest"]);
    const ctx = await createVitest("test", { ...options, cliExclude: exclude, watch: false });
    try {
      const discovered = await ctx.getRelevantTestSpecifications(filter);
      const added = ctx.getRootProject().createSpecification(path.join(ctx.config.root, "apps/new-unit.test.ts"));
      expect(discovered.length).toBeGreaterThan(1);
      expect(ctx.config.sequence.sequencer).toBe(BaseSequencer);
      for (const specs of [discovered, [...discovered, added]]) {
        const halves = [];
        for (const index of [1, 2]) {
          ctx.config.shard = { index, count: 2 };
          const selected = await new BaseSequencer(ctx).shard(specs);
          halves.push(selected.map((spec) => spec.moduleId));
        }
        expect(halves.flat().sort()).toEqual(specs.map((spec) => spec.moduleId).sort());
        expect(new Set(halves.flat()).size).toBe(specs.length);
      }
    } finally {
      await ctx.close();
    }
  });

  it("keeps Chrome on both blocking jobs and runs the serial and script checks only once", () => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
    const tail = "pnpm test:node && node scripts/web-studio/check-owners.mjs --verify-manifest";
    expect(scripts["test:unit"]).toBe(`pnpm test:unit:vitest && ${tail}`);
    expect(scripts["test:unit:vitest"]).not.toContain("&&");
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    const unit = workflow.slice(workflow.indexOf("  unit-and-typecheck:"), workflow.indexOf("  blender-seatbelt:"));
    expect(workflow).toContain("unit_shards: ${{ steps.matrix.outputs.unit_shards }}");
    expect(unit).toContain("include: ${{ fromJSON(needs.plan.outputs.unit_shards) }}");
    expect(unit).toContain("fail-fast: false");
    expect(unit).not.toContain("continue-on-error");
    expect(unit).toMatch(/Provision Chrome on Linux x64\s+if: runner.os == 'Linux'/);
    expect(unit).toMatch(/Verify native Chromium WebGL2.*\s+if: "!matrix.shard \|\| matrix.shard == '1\/2'"/);
    expect(unit).toContain('PRESSMAKE_VITEST_MAX_WORKERS: "2"');
    expect(unit).toContain("matrix.shard && format('test:unit:vitest --shard={0}', matrix.shard) || 'test:unit'");
    expect(unit).toContain("!cancelled() && matrix.shard == '1/2' && steps.unit.outcome == 'success'");
    expect(unit.split(tail)).toHaveLength(2);
  });

  it("only elides typechecks actually performed by the matching workspace build", () => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
    const filters = new Set(scripts["typecheck:after-build"].split(" "));
    const manifests = globSync(["apps/*/package.json", "packages/*/package.json",
      "packages/engines/*/package.json", "cli/package.json", "evals/package.json"]);
    for (const file of manifests) {
      const { name, scripts: commands } = JSON.parse(readFileSync(file, "utf8"));
      if (!commands?.typecheck || filters.has(name)) continue;
      // A different tsconfig, esbuild-only bundle or extra validation needs a separate check.
      const check = commands.typecheck.replace(/ --noEmit$/, "");
      expect((commands.build ?? "").split(" && "), file).toEqual(
        expect.arrayContaining(check.split(" && ")),
      );
    }
  });

  it("shares builds only across matching platforms with multiple consumers", () => {
    const pr = (file: string) => planCiMatrix({ eventName: "pull_request", changedFiles: [file] });
    expect(sharedBuildPlatforms(pr("README.md"))).toEqual([]);
    expect(sharedBuildPlatforms(pr("apps/workbench/src/styles.css"))).toEqual([]);
    expect(sharedBuildPlatforms(pr("apps/workbench/src/main.ts"))).toEqual([WINDOWS_X64]);
    const desktop = pr("apps/desktop/src/main/ipc.ts");
    expect(sharedBuildPlatforms(desktop)).toEqual([WINDOWS_X64, MACOS_ARM64]);
    expect(desktop.browser_shards).toEqual(fullPrBrowserShards);
    expect(desktop.run_package_and_smoke).toBe(true);
    const release = planCiMatrix({ eventName: "push", ref: "refs/tags/v1" });
    expect(sharedBuildPlatforms(release).map(p => p.os).sort()).toEqual(["macos-latest", "windows-11-arm", "windows-latest"]);
    expect(release.browser_shards.some(s => s.os === "ubuntu-latest")).toBe(true);
  });

  it("requires the macOS tool gate for unit and host selections and keeps pruned changes cheap", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    const tools = workflow.slice(workflow.indexOf("  blender-seatbelt:"), workflow.indexOf("  browser-gates:"));
    expect(tools).toContain("runs-on: macos-latest");
    expect(tools).toMatch(/run_unit_and_typecheck == 'true' \|\|\s+contains\(fromJSON\(needs.plan.outputs.browser_shards\)\.\*\.shard, 'host-core'\)/);
    const selected = (plan: ReturnType<typeof planCiMatrix>) =>
      plan.run_unit_and_typecheck || plan.browser_shards.some(({ shard }) => shard === "host-core");
    for (const file of ["README.md", "website/README.md"]) {
      expect(selected(planCiMatrix({ eventName: "pull_request", changedFiles: [file] })), file).toBe(false);
    }
    for (const plan of [
      planCiMatrix({ eventName: "pull_request", changedFiles: ["apps/desktop/src/main/worker-bridge.test.ts"] }),
      planCiMatrix({ eventName: "push", ref: "refs/heads/main", changedFiles: ["packages/studio-host/src/studio-host.ts"] }),
      planCiMatrix({ eventName: "push", ref: "refs/tags/v1" }),
      planCiMatrix({ eventName: "workflow_dispatch", inputs: { full_ci: true } }),
    ]) expect(selected(plan)).toBe(true);
    expect(tools).toContain("actions/cache@v5");
    expect(tools).toMatch(/BLENDER_SHA256: [0-9a-f]{64}\s/);
    expect(tools).toContain("shasum -a 256 -c -");
    expect(tools).toContain('cap.sandboxMode === "os-sandbox-verified"');
    expect(tools).toContain("PRESSMAKE_WAVE3E: seatbelt");
    const selector = new RegExp(tools.match(/-t '([^']+)'/)![1]!);
    for (const scenario of ["win", "second round"]) {
      expect(selector.test("seals only verified improvements after a recovered tool failure (" + scenario + ")")).toBe(true);
    }
    expect(selector.test("[Seatbelt] drains a live Blender process and its journal before cancel returns")).toBe(true);
    const pack = workflow.slice(workflow.indexOf("  package-and-smoke:"));
    expect(pack).toMatch(/needs: \[.*blender-seatbelt/);
    expect(pack).toContain("needs.blender-seatbelt.result == 'success'");
    const unit = workflow.slice(workflow.indexOf("  unit-and-typecheck:"), workflow.indexOf("  blender-seatbelt:"));
    expect(unit).toContain("PRESSMAKE_WORKER_TESTS: unit");
    expect(unit).toMatch(/PRESSMAKE_WORKER_TESTS: browser[\s\S]+getContext\("webgl2"\)[\s\S]+--no-file-parallelism apps\/desktop\/src\/main\/worker-bridge.test.ts/);
  });

  it("preserves standalone checks and local packaging while CI restores before packaging", () => {
    const scripts = (file: string) => JSON.parse(readFileSync(file, "utf8")).scripts;
    const root = scripts("package.json");
    expect(root.typecheck).toBe("pnpm -r --if-present typecheck && tsc -p tsconfig.preload.json");
    expect(root["typecheck:after-build"]).toContain("&& tsc -p tsconfig.preload.json");
    const preload = JSON.parse(readFileSync("tsconfig.preload.json", "utf8"));
    expect(preload.compilerOptions.noEmit).toBe(true);
    expect(root["typecheck:after-build"]).toContain("--filter @pressmake/studio-host");
    expect(root["typecheck:after-build"]).toContain("--filter @pressmake/workbench");
    const desktop = scripts("apps/desktop/package.json");
    expect(desktop["pack:dist"]).toContain("@pressmake/workbench build && pnpm build");
    expect(desktop["pack:dist:prebuilt"]).toBe("node scripts/run-builder.mjs");
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(workflow).toContain("run: pnpm typecheck:after-build");
    expect(workflow).toContain("runner.arch");
    expect(workflow).toContain("hashFiles('pnpm-lock.yaml')");
    const candidate = workflow.slice(
      workflow.indexOf("  pr-package-and-smoke-candidate:"),
      workflow.indexOf("  package-and-smoke:"),
    );
    expect(candidate).toMatch(/needs: \[plan, shared-build\]/);
    expect(candidate).toContain("github.event_name == 'pull_request'");
    expect(candidate).toMatch(/tar -xzf dist\.tgz[\s\S]*test -s[\s\S]*pack:dist:prebuilt[\s\S]*--gpu-probe[\s\S]*--force-canvas2d/);
    expect(candidate).toContain("# 2. Run all 35 packaged smoke checks with the Canvas2D fallback enabled.");
    expect(candidate).not.toContain("pnpm build");

    const pack = workflow.slice(workflow.indexOf("  package-and-smoke:"));
    expect(pack).toMatch(/needs: \[.*blender-seatbelt.*pr-package-and-smoke-candidate/);
    expect(pack).toContain("verify-pr-package-gate.mjs");
    expect(pack).toMatch(/\*restore-build-script[\s\S]*\*check-packaging-inputs-script[\s\S]*pack:dist:prebuilt[\s\S]*\*windows-nsis-smoke-script/);
    expect(pack).not.toContain("pnpm build");
  });

  it("Tier 1: skips all build, browser, and package jobs for pure docs/brand/metadata changes", () => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      ref: "refs/pull/42/merge",
      changedFiles: [
        "README.md",
        "README.zh-CN.md",
        "docs/ARCHITECTURE-MVP.md",
        "docs/images/showcase-en.jpg",
        "brand/pressmake-icon.svg",
        "LICENSE",
        "NOTICE",
        ".gitignore",
      ],
    });

    expect(plan.tier).toBe("docs-only");
    expect(plan.run_unit_and_typecheck).toBe(false);
    expect(plan.run_browser_gates).toBe(false);
    expect(plan.run_package_and_smoke).toBe(false);
    expect(plan.platforms).toEqual([]);
    expect(plan.browser_shards).toEqual([]);
  });

  it("does not misclassify runtime SKILL.md or AGENT_GUIDE.md as docs-only", () => {
    const skillPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/agent/skills/game-ui-frontend/SKILL.md"],
    });
    expect(skillPlan.tier).toBe("targeted");
    expect(skillPlan.run_unit_and_typecheck).toBe(true);
    expect(skillPlan.browser_shards.map((s) => s.shard)).toEqual(["workbench-cli"]);

    const engineSkillPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/engines/three-3d/skills/three-3d-creator/SKILL.md"],
    });
    expect(engineSkillPlan.tier).toBe("targeted");
    expect(engineSkillPlan.run_unit_and_typecheck).toBe(true);
    expect(engineSkillPlan.browser_shards).toEqual([]);

    const sdkGuidePlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/game-sdk/AGENT_GUIDE.md"],
    });
    expect(sdkGuidePlan.tier).toBe("full");
  });

  it("Tier 2: runs only Windows x64 Build/Unit for static media, i18n, and css changes", () => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: [
        "website/index.html",
        "website/assets/brand/voxagame-favicon.svg",
        "apps/workbench/src/media/home-hero-cove.jpg",
        "apps/workbench/src/i18n.ts",
        "apps/workbench/src/styles.css",
        "README.md",
      ],
    });

    expect(plan.tier).toBe("light-unit");
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_browser_gates).toBe(false);
    expect(plan.run_package_and_smoke).toBe(false);
    expect(plan.platforms).toEqual([WINDOWS_X64]);
    expect(plan.browser_shards).toEqual([]);
  });

  it("Tier 3: runs only Build/Unit + workbench-cli when only apps/workbench code changes", () => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["apps/workbench/src/home-lobby.ts", "apps/workbench/src/partials/home-lobby.html"],
    });

    expect(plan.tier).toBe("targeted");
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_browser_gates).toBe(true);
    expect(plan.run_package_and_smoke).toBe(false);
    expect(plan.platforms).toEqual([WINDOWS_X64]);
    expect(plan.browser_shards).toEqual([
      browserShard(WINDOWS_X64, "workbench-cli"),
    ]);
  });

  it.each([
    "website/assets/covers/pixel-dash.webp",
    "apps/workbench/src/rail-templates-craft/covers/tpl-breakwater-ops.webp",
    "apps/workbench/src/media/tpl-reedlight-post.webp",
    "packages/cloud-contract/src/official-cover-hashes.ts",
    "packages/engines/three-3d/templates/runespire-vale/src/style.css",
    "packages/engines/three-3d/templates/open-world-racing/src/main.ts",
  ])("keeps template and mobile checks for %s", file => {
    const plan = planCiMatrix({ eventName: "pull_request", changedFiles: [file, "README.md"] });
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_package_and_smoke).toBe(false);
    expect(plan.browser_shards).toEqual([
      browserShard(MACOS_ARM64, "host-templates"),
      browserShard(MACOS_ARM64, "mobile-shell"),
    ]);
    expect(sharedBuildPlatforms(plan)).toEqual([MACOS_ARM64]);
  });

  it("unions workbench and cover checks without expanding unrelated shards", () => {
    const plan = planCiMatrix({ eventName: "pull_request", changedFiles: [
      "apps/workbench/src/welcome-remix.ts", "packages/cloud-contract/src/official-cover-hashes.ts",
      "website/assets/covers/pixel-dash.webp", "website/app.js",
    ] });
    expect(plan.browser_shards).toEqual([
      browserShard(WINDOWS_X64, "workbench-cli"),
      browserShard(MACOS_ARM64, "host-templates"),
      browserShard(MACOS_ARM64, "mobile-shell"),
    ]);
  });

  it("Tier 3: prunes template changes accurately (catalog vs curated art-recipe vs pilot)", () => {
    const catalogTemplate = planCiMatrix({
      eventName: "pull_request",
      changedFiles: [
        "packages/engines/three-3d/templates/unbound-nightline/src/main.ts",
        "packages/engines/phaser-2d/templates/cozy-garden/src/game/sim.ts",
      ],
    });
    expect(catalogTemplate.tier).toBe("targeted");
    expect(catalogTemplate.platforms).toEqual([WINDOWS_X64]);
    expect(catalogTemplate.browser_shards).toEqual([
      browserShard(MACOS_ARM64, "host-templates"),
      browserShard(MACOS_ARM64, "mobile-shell"),
    ]);
    expect(catalogTemplate.run_package_and_smoke).toBe(false);

    const curatedArtTemplate = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/engines/three-3d/templates/reedlight-post/src/main.ts"],
    });
    expect(curatedArtTemplate.tier).toBe("targeted");
    expect(curatedArtTemplate.browser_shards).toEqual([
      browserShard(MACOS_ARM64, "host-templates"),
      browserShard(MACOS_ARM64, "host-e2e"),
      browserShard(MACOS_ARM64, "mobile-shell"),
    ]);

    const pilotTemplate = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/engines/three-3d/templates/harbor-post-pilot/src/main.ts"],
    });
    expect(pilotTemplate.tier).toBe("targeted");
    expect(pilotTemplate.browser_shards).toEqual([
      browserShard(MACOS_ARM64, "host-templates"),
      browserShard(MACOS_ARM64, "mobile-shell"),
    ]);
  });

  it("Tier 3: routes mobile-shell to macOS PR smoke and defers heavy pilots & soak/stage1 evals out of PRs", () => {
    const mobileShellPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/playtest/src/cloud-mobile-play-shell.test.ts"],
    });
    expect(mobileShellPlan.tier).toBe("targeted");
    expect(mobileShellPlan.run_browser_gates).toBe(true);
    expect(mobileShellPlan.run_package_and_smoke).toBe(false);
    expect(mobileShellPlan.browser_shards).toEqual([browserShard(MACOS_ARM64, "mobile-shell")]);

    const heavyPilotPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/playtest/src/original-stage-second-sentence.test.ts"],
    });
    expect(heavyPilotPlan.tier).toBe("targeted");
    expect(heavyPilotPlan.run_unit_and_typecheck).toBe(true);
    expect(heavyPilotPlan.run_browser_gates).toBe(false);
    expect(heavyPilotPlan.browser_shards).toEqual([]);

    const heavyEvalPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["evals/src/m2-soak.test.ts", "evals/src/stage1-eval.test.ts"],
    });
    expect(heavyEvalPlan.tier).toBe("targeted");
    expect(heavyEvalPlan.run_unit_and_typecheck).toBe(true);
    expect(heavyEvalPlan.run_browser_gates).toBe(false);
    expect(heavyEvalPlan.browser_shards).toEqual([]);
  });

  it("Tier 3: routes playtest, cloud contract, agent, and cli changes to minimal shards", () => {
    const playtestPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/playtest/src/runner.ts"],
    });
    expect(playtestPlan.tier).toBe("targeted");
    expect(playtestPlan.browser_shards).toEqual(playtestCoreShards(WINDOWS_X64));

    const cloudPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/cloud-contract/src/index.ts"],
    });
    expect(cloudPlan.tier).toBe("targeted");
    expect(cloudPlan.run_unit_and_typecheck).toBe(true);
    expect(cloudPlan.run_browser_gates).toBe(false);
    expect(cloudPlan.run_package_and_smoke).toBe(false);
    expect(cloudPlan.platforms).toEqual([WINDOWS_X64]);
    expect(cloudPlan.browser_shards).toEqual([]);

    const agentCliPlan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["packages/agent/src/tools.ts", "cli/src/index.ts"],
    });
    expect(agentCliPlan.tier).toBe("targeted");
    expect(agentCliPlan.browser_shards).toEqual([browserShard(WINDOWS_X64, "workbench-cli")]);
  });

  it.each([
    ["pull_request", WINDOWS_X64],
    ["push", LINUX_X64],
  ] as const)("splits only playtest-core on a targeted %s and preserves shared builds", (eventName, platform) => {
    const plan = planCiMatrix({ eventName, changedFiles: [
      "packages/playtest/src/citrus-faults.browser.test.ts",
      "packages/playtest/src/citrus-progressive-fixture.ts",
    ] });
    expect(plan.browser_shards).toEqual(playtestCoreShards(platform));
    expect(plan.unit_shards).toHaveLength(eventName === "push" ? 2 : 1);
    expect(sharedBuildPlatforms(plan)).toEqual([platform]);
    expect(plan.run_package_and_smoke).toBe(false);
    const workbench = planCiMatrix({ eventName, changedFiles: ["packages/playtest/src/workbench-platform-publish.test.ts"] });
    expect(workbench.browser_shards).toEqual([browserShard(platform, "workbench-cli")]);

    const full = planCiMatrix({ eventName, changedFiles: [".github/workflows/ci.yml"] });
    expect(full.browser_shards).toHaveLength(12);
    expect(full.browser_shards.filter((s) => s.shard === "playtest-core")).toEqual(playtestCoreShards(WINDOWS_X64));
    expect(full.run_package_and_smoke).toBe(true);
  });

  it("retains the full host matrix and isolated checks for a push touching studio-host", () => {
    const plan = planCiMatrix({
      eventName: "push", ref: "refs/heads/main", changedFiles: ["packages/studio-host/src/host.ts"],
    });
    expect(plan.tier).toBe("full");
    expect(plan.browser_shards.map(s => s.shard)).toEqual(fullPrBrowserShards.map(s => s.shard));
    expect(plan.browser_shards[0]).toMatchObject({ ...WINDOWS_X64, hostPart: 1 });
    expect(plan.browser_shards[1]?.runIsolatedStudioHost).toBe(true);
  });

  it("Tier 3: combines core and heavy shards once each without adding a package job", () => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      ref: "refs/pull/42/merge",
      changedFiles: [
        "packages/engines/three-3d/src/index.ts",
        "packages/engines/three-3d/templates/reedlight-post/src/main.ts",
      ],
    });

    expect(plan).toMatchObject({
      tier: "targeted",
      run_unit_and_typecheck: true,
      run_browser_gates: true,
      run_package_and_smoke: false,
    });
    expect(plan.platforms).toEqual([WINDOWS_X64]);
    expect(plan.browser_shards).toEqual([
      ...windowsHostCoreShards(),
      ...playtestCoreShards(WINDOWS_X64),
      browserShard(MACOS_ARM64, "host-templates"),
      browserShard(MACOS_ARM64, "host-e2e"),
      browserShard(MACOS_ARM64, "mobile-shell"),
    ]);
  });

  it("applies smart pruning on push to main as well (e.g. merged cover PR)", () => {
    const pushCoverPlan = planCiMatrix({
      eventName: "push",
      ref: "refs/heads/main",
      changedFiles: ["apps/workbench/src/rail-templates-craft/covers/tpl-reedlight-post.webp"],
    });
    expect(pushCoverPlan.tier).toBe("targeted");
    expect(pushCoverPlan.run_unit_and_typecheck).toBe(true);
    expect(pushCoverPlan.browser_shards).toEqual([
      browserShard(LINUX_X64, "host-templates"),
      browserShard(LINUX_X64, "mobile-shell"),
    ]);
    expect(pushCoverPlan.run_package_and_smoke).toBe(false);
    expect(pushCoverPlan.platforms).toEqual([LINUX_X64]);
  });

  it.each([
    "apps/desktop/src/main.ts",
    "apps/desktop/package.json",
    "packages/core/scripts/stage-runtime.mjs",
    "packages/engines/godot-4/scripts/fetch-godot.mjs",
    "pnpm-lock.yaml",
    ".github/workflows/ci.yml",
  ])("Tier 4: triggers full PR core shards + desktop package smoke when %s changes", (packagingFile) => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["README.md", packagingFile],
    });

    expect(plan.tier).toBe("full");
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_browser_gates).toBe(true);
    expect(plan.run_package_and_smoke).toBe(true);
    expect(plan.platforms).toEqual([WINDOWS_X64]);
    expect(plan.browser_shards).toEqual(fullPrBrowserShards);
  });

  it.each([
    "apps/desktop/src/main/ipc.test.ts",
    "packages/core/src/index.ts",
    "packages/protocol/src/index.ts",
    "packages/studio-host/src/host.ts",
    "apps/pressmake-cloud/src/index.ts",
    ".github/README.md",
    "packages/three-runtime/src/index.ts",
    "packages/game-sdk/src/index.ts",
    "package.json",
    ".github/scripts/plan-ci-matrix.mjs",
    "unknown-new-dir/file.ts",
  ])("Tier 4: runs full PR core shards without desktop package smoke when non-packaging %s changes", (criticalFile) => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      changedFiles: ["website/assets/covers/gate-rush.webp", criticalFile],
    });

    expect(plan.tier).toBe("full");
    expect(plan.run_unit_and_typecheck).toBe(true);
    expect(plan.run_browser_gates).toBe(true);
    expect(plan.run_package_and_smoke).toBe(false);
    expect(plan.platforms).toEqual([WINDOWS_X64]);
    expect(plan.browser_shards).toEqual(fullPrBrowserShards);
  });

  it("Tier 4: runs heavy pilots, soak/stage1 evals, and package smoke on workflow_dispatch, nightly schedule, and release tags", () => {
    const manualFull = planCiMatrix({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      inputs: { full_ci: true },
      changedFiles: ["README.md"],
    });
    expect(manualFull.tier).toBe("full");
    expect(manualFull.browser_shards).toEqual([
      ...windowsHostCoreShards(),
      ...playtestCoreShards(WINDOWS_X64),
      browserShard(WINDOWS_X64, "workbench-cli"),
      browserShard(LINUX_X64, "host-templates"),
      browserShard(LINUX_X64, "host-e2e"),
      browserShard(LINUX_X64, "mobile-shell"),
      browserShard(LINUX_X64, "playtest-pilots"),
      browserShard(LINUX_X64, "heavy-evals"),
    ]);
    expect(manualFull.run_package_and_smoke).toBe(true);

    const nightly = planCiMatrix({
      eventName: "schedule",
      ref: "refs/heads/main",
      changedFiles: null,
    });
    expect(nightly.tier).toBe("full");
    expect(nightly.run_package_and_smoke).toBe(true);
    expect(nightly.browser_shards).toHaveLength(14);
    expect(nightly.browser_shards).toEqual(manualFull.browser_shards);

    const allPlatforms = planCiMatrix({
      eventName: "workflow_dispatch",
      ref: "refs/heads/main",
      inputs: { run_all_platforms: true },
      changedFiles: ["README.md"],
    });
    expect(allPlatforms.tier).toBe("full");
    expect(allPlatforms.platforms.map((p) => p.label)).toEqual([
      "macOS arm64",
      "Windows x64",
      "Windows arm64",
    ]);
    expect(allPlatforms.browser_shards).toEqual(
      expect.arrayContaining([
        browserShard(MACOS_ARM64, "host-core"),
        ...windowsHostCoreShards(),
        browserShard(WINDOWS_ARM64, "host-core"),
        browserShard(MACOS_ARM64, "mobile-shell"),
        browserShard(MACOS_ARM64, "playtest-pilots"),
        browserShard(LINUX_X64, "heavy-evals"),
      ]),
    );
    const allHostCore = allPlatforms.browser_shards.filter((s) => s.shard === "host-core");
    expect(allHostCore.map((s) => s.displayName)).toEqual([
      "macOS arm64 · host-core",
      "Windows x64 · host-core (1/4)",
      "Windows x64 · host-core (2/4)",
      "Windows x64 · host-core (3/4)",
      "Windows x64 · host-core (4/4)",
      "Windows arm64 · host-core",
    ]);
    expect(allHostCore.filter((s) => s.runIsolatedStudioHost).map((s) => s.displayName)).toEqual([
      "macOS arm64 · host-core",
      "Windows x64 · host-core (2/4)",
      "Windows arm64 · host-core",
    ]);

    const releaseTag = planCiMatrix({
      eventName: "push",
      ref: "refs/tags/v0.2.0",
      changedFiles: null,
    });
    expect(releaseTag.tier).toBe("full");
    expect(releaseTag.run_package_and_smoke).toBe(true);
    expect(releaseTag.platforms.map((p) => p.label)).toEqual([
      "macOS arm64",
      "Windows x64",
      "Windows arm64",
    ]);
    expect(releaseTag.browser_shards).toEqual(allPlatforms.browser_shards);
    expect(releaseTag.browser_shards).toHaveLength(20);
    expect(new Set(releaseTag.browser_shards.map(s => s.displayName)).size).toBe(20);
    expect(releaseTag.browser_shards.filter(s => s.shard === "playtest-core")).toEqual([
      browserShard(MACOS_ARM64, "playtest-core"),
      ...playtestCoreShards(WINDOWS_X64),
      browserShard(WINDOWS_ARM64, "playtest-core"),
    ]);
  });

  it.each([
    { tag: "mac-1", platforms: [MACOS_ARM64, WINDOWS_X64] },
    { tag: "win-arm64-1", platforms: [WINDOWS_X64, WINDOWS_ARM64] },
  ])("preserves the $tag release matrix and single isolated step per host platform", ({ tag, platforms }) => {
    const plan = planCiMatrix({ eventName: "push", ref: `refs/tags/${tag}`, changedFiles: ["README.md"] });
    expect(plan.platforms).toEqual(platforms);
    expect(plan.run_package_and_smoke).toBe(true);
    expect(plan.browser_shards.filter((s) => s.shard === "host-core")).toEqual(
      platforms.map((platform) => platform === WINDOWS_X64
        ? windowsHostCoreShards()
        : [browserShard(platform, "host-core")]).flat(),
    );
    expect(plan.browser_shards.filter((s) => s.runIsolatedStudioHost).map((s) => s.label))
      .toEqual(platforms.map((p) => p.label));
    expect(plan.browser_shards.map((s) => s.shard)).toEqual(
      expect.arrayContaining(["playtest-pilots", "heavy-evals"]),
    );
  });

  it.each([
    { changedFiles: null, reason: "changed files unavailable" },
    { changedFiles: [], reason: "empty changed file list" },
  ])("Tier 4: falls back to the full PR matrix when $reason", ({ changedFiles, reason }) => {
    const plan = planCiMatrix({
      eventName: "pull_request",
      ref: "refs/pull/99/merge",
      changedFiles,
    });

    expect(plan).toMatchObject({
      tier: "full",
      reason: `${reason} (safe fallback to full CI)`,
      run_unit_and_typecheck: true,
      run_browser_gates: true,
      run_package_and_smoke: true,
    });
    expect(plan.platforms).toEqual([WINDOWS_X64]);
    expect(plan.browser_shards).toEqual(fullPrBrowserShards);
  });

  it("detects changed files via git for pull_request and push, and falls back safely on invalid SHAs", () => {
    const repo = makeTempDir("pm-ci-plan-");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

    mkdirSync(path.join(repo, "docs"), { recursive: true });
    mkdirSync(path.join(repo, "apps/workbench/src/media"), { recursive: true });
    writeFileSync(path.join(repo, "README.md"), "init\n");
    git("init", "-q");
    git("config", "user.name", "CI Test");
    git("config", "user.email", "ci@example.test");
    git("config", "commit.gpgsign", "false");
    git("add", ".");
    git("commit", "-qm", "initial");
    const baseSha = git("rev-parse", "HEAD");

    git("checkout", "-qb", "feature/cover");
    writeFileSync(path.join(repo, "apps/workbench/src/media/cover.webp"), "webp");
    git("add", ".");
    git("commit", "-qm", "update cover");
    const headSha = git("rev-parse", "HEAD");

    const prFiles = detectChangedFilesFromGit({
      eventName: "pull_request",
      baseSha,
      headSha,
      cwd: repo,
    });
    expect(prFiles).toEqual(["apps/workbench/src/media/cover.webp"]);

    const pushFiles = detectChangedFilesFromGit({
      eventName: "push",
      beforeSha: baseSha,
      afterSha: headSha,
      ref: "refs/heads/main",
      cwd: repo,
    });
    expect(pushFiles).toEqual(["apps/workbench/src/media/cover.webp"]);

    const zeroBefore = detectChangedFilesFromGit({
      eventName: "push",
      beforeSha: "0000000000000000000000000000000000000000",
      afterSha: headSha,
      ref: "refs/heads/main",
      cwd: repo,
    });
    expect(zeroBefore).toBeNull();

    const missingCommit = detectChangedFilesFromGit({
      eventName: "pull_request",
      baseSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      headSha,
      cwd: repo,
    });
    expect(missingCommit).toBeNull();
  });

  it("writes expected GitHub Actions outputs and step summary when executed as CLI", () => {
    const tmp = makeTempDir("pm-ci-cli-");
    const outputFile = path.join(tmp, "github_output.txt");
    const summaryFile = path.join(tmp, "github_summary.md");
    writeFileSync(outputFile, "");
    writeFileSync(summaryFile, "");

    const scriptPath = path.resolve(".github/scripts/plan-ci-matrix.mjs");
    const proc = spawnSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        EVENT_NAME: "pull_request",
        GITHUB_REF_STR: "refs/pull/12/merge",
        CHANGED_FILES_JSON: JSON.stringify([
          "website/app.js",
        ]),
        GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    });
    expect(proc.status).toBe(0);

    const out = readFileSync(outputFile, "utf8");
    expect(out).toContain("shared_builds=[]\n");
    expect(out).toContain("shared_labels=[]\n");
    expect(out).toContain("tier=light-unit\n");
    expect(out).toContain("run_unit_and_typecheck=true\n");
    expect(out).toContain("run_browser_gates=false\n");
    expect(out).toContain("run_package_and_smoke=false\n");
    expect(out).toContain(`platforms=${JSON.stringify([WINDOWS_X64])}\n`);
    expect(out).toContain(`unit_shards=${JSON.stringify([WINDOWS_X64])}\n`);
    expect(out).toContain("browser_shards=[]\n");

    const summary = readFileSync(summaryFile, "utf8");
    expect(summary).toContain("CI Smart Pruning Plan");
    expect(summary).toContain("`light-unit`");
  });

  it("normalizes Windows-style separators in paths and formats markdown summary", () => {
    expect(classifyChangedFile(".\\docs\\README.md").tier).toBe("docs-only");
    const summary = formatStepSummaryMarkdown(
      planCiMatrix({ eventName: "pull_request", changedFiles: ["docs/README.md"] }),
    );
    expect(summary).toContain("`docs-only`");
    expect(summary).toContain("skipped");

    const hostSummary = formatStepSummaryMarkdown(
      planCiMatrix({ eventName: "pull_request", changedFiles: ["packages/studio-host/src/host.ts"] }),
    );
    for (const part of [1, 2, 3, 4]) {
      expect(hostSummary).toContain(`Windows x64 · host-core (${part}/4)`);
      expect(hostSummary).toContain(`Windows x64 · playtest-core (${part}/4)`);
    }
  });

  it("keeps browser jobs on the native ARM64 Edge provisioned for the Windows worker", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(workflow).toContain("- &native-edge");
    const browser = workflow.slice(workflow.indexOf("  browser-gates:"), workflow.indexOf("  pr-package-and-smoke-candidate:"));
    expect(browser).toContain("- *native-edge");
    expect(browser).toContain("if: runner.os != 'Windows' || runner.arch != 'ARM64'");
    expect(browser).not.toContain("--only-shell || true");
  });

  it("wires Windows x64 host-core 4-sharding and isolated studio-host guard in ci.yml", () => {
    const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
    const browserGates = workflow.slice(
      workflow.indexOf("  browser-gates:"),
      workflow.indexOf("  pr-package-and-smoke-candidate:"),
    );
    expect(browserGates).toContain(
      "name: Browser Gates (${{ matrix.displayName || format('{0} · {1}', matrix.label, matrix.shard) }})",
    );
    expect(browserGates).toContain("PRESSMAKE_HOST_CORE_SHARD_GROUPS: ${{ matrix.hostPart && '1' || '' }}");
    expect(browserGates).toContain(
      "format('--shard={0}/{1}', matrix.hostPart, matrix.hostParts)",
    );
    expect(browserGates).not.toMatch(/--\s+\$\{\{.*--shard/);
    const isolatedStep = browserGates.slice(
      browserGates.indexOf("Isolate the real dual-viewport bootstrap, tuning and export cycle"),
    );
    expect(isolatedStep).toContain("matrix.runIsolatedStudioHost == true");
    expect(isolatedStep).toContain("(steps.shard.outcome == 'success' || steps.shard.outcome == 'failure')");
    expect(isolatedStep).toContain("!cancelled()");
    expect(isolatedStep).not.toContain("PRESSMAKE_HOST_CORE_SHARD_GROUPS");
  });
});
