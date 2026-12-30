import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluatePrPackageGate,
  evaluatePrPackageGateFromEnv,
  type PrPackageGateInput,
} from "./verify-pr-package-gate.mjs";

const requireFromCore = createRequire(path.resolve("packages/core/package.json"));
const yaml = requireFromCore("yaml") as { parse: (source: string) => Record<string, unknown> };

interface WorkflowStep {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  needs?: string | string[];
  if?: string;
  "runs-on"?: string;
  outputs?: Record<string, string>;
  strategy?: { matrix: { include: string } };
  steps?: WorkflowStep[];
}

interface ParsedWorkflow {
  jobs: Record<string, WorkflowJob>;
}

const VALID_SHA = "2010094e96a1047e810069a4c550f68db2d2dd46";
const VALID_DIST_SHA256 = createHash("sha256").update("prebuilt-dist-archive").digest("hex");
const VALID_ARTIFACT = `dist-${VALID_SHA}-Windows-X64-node22.23.3-pnpm10.33.0-deadbeef`;
const WINDOWS_BUILD = { label: "Windows x64", platform: "windows", os: "windows-latest" };
const BROWSER_RESULTS = {
  host_1: "success", host_2: "success", host_3: "success", host_4: "success", isolated: "success",
  playtest_1: "success", playtest_2: "success", playtest_3: "success", playtest_4: "success",
  workbench: "success", templates: "success", e2e: "success", mobile: "success",
};
const JOB_RESULTS = ["success", "failure", "cancelled", "skipped"] as const;
type JobResult = (typeof JOB_RESULTS)[number];

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function parseCiWorkflow(): ParsedWorkflow {
  const source = readFileSync(path.resolve(".github/workflows/ci.yml"), "utf8");
  return yaml.parse(source) as unknown as ParsedWorkflow;
}

interface GhaEvalContext {
  cancelled: boolean;
  github: { event_name: string };
  matrix: { label: string; platform: string; runIsolatedStudioHost?: boolean; shard?: string };
  steps?: { shard: { outcome: JobResult } };
  needs: {
    plan: {
      result: JobResult;
      outputs: {
        run_unit_and_typecheck: string;
        run_browser_gates: string;
        run_package_and_smoke: string;
        platforms: string;
        shared_builds: string;
        shared_labels: string;
        browser_shards: string;
      };
    };
    "shared-build": { result: JobResult };
    "unit-and-typecheck": { result: JobResult };
    "browser-gates": { result: JobResult };
    "blender-seatbelt": { result: JobResult };
    "pr-package-and-smoke-candidate": { result: JobResult };
  };
}

// Faithful offline evaluator for the GitHub Actions job `if:` expressions used in ci.yml.
function evalJobIf(rawExpr: string | undefined, ctx: GhaEvalContext, jobNeeds: string[]): boolean {
  const needsResults = jobNeeds.map(
    (need) => ctx.needs[need as keyof GhaEvalContext["needs"]].result,
  );
  const allNeedsSuccess = needsResults.every((r) => r === "success");
  const anyNeedFailure = needsResults.some((r) => r === "failure");
  return evalGhaIf(rawExpr, ctx, !ctx.cancelled && allNeedsSuccess, !ctx.cancelled && anyNeedFailure);
}

// Faithful offline evaluator for step-level `if:` expressions (where `success()` checks prior steps, not `needs`).
function evalStepIf(
  rawExpr: string | undefined,
  ctx: GhaEvalContext,
  priorStepsOk = true,
): boolean {
  return evalGhaIf(rawExpr, ctx, !ctx.cancelled && priorStepsOk, !ctx.cancelled && !priorStepsOk);
}

function evalGhaIf(
  rawExpr: string | undefined,
  ctx: GhaEvalContext,
  successVal: boolean,
  failureVal: boolean,
): boolean {
  const expr = (rawExpr ?? "success()").trim();
  const hasStatusFn = /\b(?:always|success|failure|cancelled)\s*\(\)/.test(expr);
  const effectiveExpr = hasStatusFn ? expr : `success() && (${expr})`;

  const jsExpr = effectiveExpr
    .replaceAll("always()", "true")
    .replaceAll("cancelled()", String(ctx.cancelled))
    .replaceAll("success()", String(successVal))
    .replaceAll("failure()", String(failureVal))
    .replaceAll(
      "fromJSON(needs.plan.outputs.platforms).*.label",
      "JSON.parse(ctx.needs.plan.outputs.platforms).map(p => p.label)",
    )
    .replaceAll(
      "fromJSON(needs.plan.outputs.browser_shards).*.shard",
      "JSON.parse(ctx.needs.plan.outputs.browser_shards).map(s => s.shard)",
    )
    .replaceAll(
      "fromJSON(needs.plan.outputs.shared_labels)",
      "JSON.parse(ctx.needs.plan.outputs.shared_labels)",
    )
    .replaceAll("needs.shared-build.result", "ctx.needs['shared-build'].result")
    .replaceAll("needs.unit-and-typecheck.result", "ctx.needs['unit-and-typecheck'].result")
    .replaceAll("needs.browser-gates.result", "ctx.needs['browser-gates'].result")
    .replaceAll("needs.blender-seatbelt.result", "ctx.needs['blender-seatbelt'].result")
    .replaceAll("needs.pr-package-and-smoke-candidate.result", "ctx.needs['pr-package-and-smoke-candidate'].result")
    .replaceAll("needs.plan.result", "ctx.needs.plan.result")
    .replace(/(?<!ctx\.)needs\.plan\.outputs\./g, "ctx.needs.plan.outputs.")
    .replaceAll("github.event_name", "ctx.github.event_name")
    .replaceAll("steps.shard.outcome", "ctx.steps.shard.outcome")
    .replaceAll("matrix.runIsolatedStudioHost", "ctx.matrix.runIsolatedStudioHost")
    .replaceAll("matrix.shard", "ctx.matrix.shard")
    .replaceAll("matrix.label", "ctx.matrix.label")
    .replaceAll("matrix.platform", "ctx.matrix.platform");

  // Translate GitHub Actions `contains(haystack, needle)` to helper call.
  const contains = (haystack: unknown, needle: string) =>
    Array.isArray(haystack) ? haystack.includes(needle) : String(haystack).includes(needle);

  // Strict check that no unexpanded GitHub Actions tokens remain.
  expect(jsExpr, `Unrecognized token in expression: ${expr}`).not.toMatch(/(?<!ctx\.)\bneeds\.[a-z-]+/);

  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function("ctx", "contains", `return Boolean(${jsExpr});`);
  return Boolean(fn(ctx, contains));
}

function makePassingGateInput(overrides: Partial<PrPackageGateInput> = {}): PrPackageGateInput {
  return {
    eventName: "pull_request",
    githubSha: VALID_SHA,
    matrixLabel: "Windows x64",
    matrixPlatform: "windows",
    plan: {
      runUnitAndTypecheck: true,
      runBrowserGates: true,
      runPackageAndSmoke: true,
      sharedBuilds: [WINDOWS_BUILD, { label: "macOS arm64" }],
      sharedLabels: ["Windows x64", "macOS arm64"],
    },
    browserResults: BROWSER_RESULTS,
    needs: {
      plan: "success",
      sharedBuild: "success",
      unitAndTypecheck: "success",
      browserGates: "success",
      blenderSeatbelt: "success",
      prPackageAndSmokeCandidate: "success",
    },
    expectedBuildArtifact: VALID_ARTIFACT,
    candidate: {
      verifiedSha: VALID_SHA,
      verifiedDistSha256: VALID_DIST_SHA256,
      verifiedBuildArtifact: VALID_ARTIFACT,
      verifiedPlatform: "windows",
      verifiedLabel: "Windows x64",
      verifiedSmokePassed: "true",
    },
    sharedBuildDigest: {
      distSha256File: VALID_DIST_SHA256,
      actualDistTarSha256: VALID_DIST_SHA256,
    },
    ...overrides,
  };
}

function makeGhaContext(
  eventName: string,
  overrides: {
    cancelled?: boolean;
    runPackageAndSmoke?: boolean;
    runUnit?: boolean;
    runBrowser?: boolean;
    needs?: Partial<Record<keyof GhaEvalContext["needs"], JobResult>>;
  } = {},
): GhaEvalContext {
  const runUnit = overrides.runUnit ?? true;
  const runBrowser = overrides.runBrowser ?? true;
  const runPackageAndSmoke = overrides.runPackageAndSmoke ?? true;
  return {
    cancelled: overrides.cancelled ?? false,
    github: { event_name: eventName },
    matrix: { label: "Windows x64", platform: "windows" },
    needs: {
      plan: {
        result: overrides.needs?.plan ?? "success",
        outputs: {
          run_unit_and_typecheck: String(runUnit),
          run_browser_gates: String(runBrowser),
          run_package_and_smoke: String(runPackageAndSmoke),
          platforms: JSON.stringify([{ label: "Windows x64", os: "windows-latest", platform: "windows" }]),
          shared_builds: JSON.stringify([{ label: "Windows x64", os: "windows-latest", platform: "windows" }]),
          shared_labels: JSON.stringify(["Windows x64"]),
          browser_shards: JSON.stringify(
            runBrowser ? [{ label: "Windows x64", shard: "host-core" }] : [],
          ),
        },
      },
      "shared-build": { result: overrides.needs?.["shared-build"] ?? "success" },
      "unit-and-typecheck": { result: overrides.needs?.["unit-and-typecheck"] ?? "success" },
      "browser-gates": { result: overrides.needs?.["browser-gates"] ?? "success" },
      "blender-seatbelt": { result: overrides.needs?.["blender-seatbelt"] ?? "success" },
      "pr-package-and-smoke-candidate": {
        result: overrides.needs?.["pr-package-and-smoke-candidate"] ?? (eventName === "pull_request" ? "success" : "skipped"),
      },
    },
  };
}

describe("P1a ci.yml workflow & verify-pr-package-gate", () => {
  it("parses ci.yml YAML cleanly and guarantees byte-for-byte identical Windows packaging & smoke checks between PR candidate and release job", () => {
    const workflow = parseCiWorkflow();
    const candidate = workflow.jobs["pr-package-and-smoke-candidate"];
    const pack = workflow.jobs["package-and-smoke"];

    expect(candidate).toBeDefined();
    expect(pack).toBeDefined();
    expect(candidate!.name).toBe("Desktop Package & Smoke Candidate (Windows x64)");
    expect(candidate!.needs).toEqual(["plan", "shared-build"]);
    expect(candidate!["runs-on"]).toBe("windows-latest");

    expect(pack!.name).toBe("Desktop Package & Smoke (${{ matrix.label }})");
    expect(pack!.needs).toEqual([
      "plan",
      "shared-build",
      "unit-and-typecheck",
      "browser-gates",
      "blender-seatbelt",
      "pr-package-and-smoke-candidate",
    ]);
    expect(pack!["runs-on"]).toBe(
      "${{ (github.event_name == 'pull_request' && matrix.label == 'Windows x64') && 'ubuntu-latest' || matrix.os }}",
    );

    // Ensure no code signing or artifact upload occurs in PR candidate packaging.
    const candidateSteps = candidate!.steps ?? [];
    expect(candidateSteps.some((s) => s.uses?.startsWith("actions/upload-artifact"))).toBe(false);
    const candidatePackStep = candidateSteps.find((s) => s.run?.includes("pack:dist:prebuilt"));
    expect(candidatePackStep?.env?.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    expect(candidateSteps.find((s) => s.id === "record-candidate")?.if).toBe("steps.smoke.outcome == 'success'");
    expect(candidateSteps.find((s) => s.id === "smoke")?.run).toContain("--force-canvas2d");

    // Verify resolved YAML anchors produce byte-for-byte identical input checks and Windows NSIS smoke steps.
    const candidateInputCheck = candidateSteps.find((s) => s.name === "Check packaging inputs")?.run;
    const packSteps = pack!.steps ?? [];
    const packInputCheck = packSteps.find((s) => s.name === "Check packaging inputs")?.run;
    expect(candidateInputCheck).toBeTruthy();
    expect(candidateInputCheck).toBe(packInputCheck);

    const smokeStepName =
      "Verify Windows NSIS silent install, packaged smoke, overwrite upgrade & silent uninstall";
    const candidateSmoke = candidateSteps.find((s) => s.name === smokeStepName)?.run;
    const packSmoke = packSteps.find((s) => s.name === smokeStepName)?.run;
    expect(candidateSmoke).toBeTruthy();
    expect(candidateSmoke).toBe(packSmoke);
    expect(candidateSmoke).toContain("--gpu-probe");
    expect(candidateSmoke).toContain("--force-canvas2d");
    expect(candidateSmoke).toContain("35 packaged smoke checks");
    expect(candidateSmoke).not.toContain("32 packaged smoke checks");
    expect(candidateSmoke).toContain("Starting NSIS overwrite install");
    expect(candidateSmoke).toContain("Verified NSIS silent uninstall");
    expect(candidateSmoke).toContain("*playwright*");

    // Verify every non-PR packaging step in package-and-smoke is guarded off on PRs, and PR steps only run on PRs.
    const prVerifyStep = packSteps.find((s) => s.run?.includes("verify-pr-package-gate.mjs"));
    expect(prVerifyStep).toBeDefined();
    expect(prVerifyStep!.env?.BROWSER_RESULTS_JSON).toBe("${{ toJSON(needs.browser-gates.outputs) }}");
    expect(prVerifyStep!.if).not.toContain("always()");
    expect(prVerifyStep!.if).toContain("!cancelled()");
    expect(prVerifyStep!.if).toContain("github.event_name == 'pull_request'");
    for (const step of packSteps) {
      if (step.name === "Checkout repository") continue;
      expect(step.if, `step "${step.name}" must be explicitly event-gated`).toBeTruthy();
    }
  });

  it("never passes PR package-and-smoke when ANY single upstream job is failure, cancelled, or unexpectedly skipped", () => {
    const workflow = parseCiWorkflow();
    const pack = workflow.jobs["package-and-smoke"]!;
    const packNeeds = pack.needs as string[];

    // Baseline: all upstream jobs succeeded -> runs on PR and passes gate.
    const baseCtx = makeGhaContext("pull_request");
    expect(evalJobIf(pack.if, baseCtx, packNeeds)).toBe(true);
    expect(evaluatePrPackageGate(makePassingGateInput()).ok).toBe(true);

    // On PR, only Checkout + PR summary steps run; all non-PR packaging steps are skipped.
    const packSteps = pack.steps ?? [];
    for (const step of packSteps) {
      const runs = evalStepIf(step.if, baseCtx, true);
      if (
        step.name === "Checkout repository" ||
        step.if?.includes("github.event_name == 'pull_request'")
      ) {
        expect(runs, `PR step should run: ${step.name}`).toBe(true);
      } else {
        expect(runs, `Non-PR step must not run on PR: ${step.name}`).toBe(false);
      }
    }

    // Every non-success state for every single upstream dependency MUST block passage.
    const upstreamMapping: Array<{
      ghaKey: keyof GhaEvalContext["needs"];
      gateKey: keyof PrPackageGateInput["needs"];
    }> = [
      { ghaKey: "plan", gateKey: "plan" },
      { ghaKey: "shared-build", gateKey: "sharedBuild" },
      { ghaKey: "unit-and-typecheck", gateKey: "unitAndTypecheck" },
      { ghaKey: "browser-gates", gateKey: "browserGates" },
      { ghaKey: "blender-seatbelt", gateKey: "blenderSeatbelt" },
      { ghaKey: "pr-package-and-smoke-candidate", gateKey: "prPackageAndSmokeCandidate" },
    ];

    for (const { ghaKey, gateKey } of upstreamMapping) {
      for (const badState of ["failure", "cancelled", "skipped"] as const) {
        const ctx = makeGhaContext("pull_request", { needs: { [ghaKey]: badState } });
        const jobRuns = evalJobIf(pack.if, ctx, packNeeds);

        expect(jobRuns, `PR gate must fail explicitly when ${ghaKey}=${badState}`).toBe(true);

        const baseInput = makePassingGateInput();
        const gateRes = evaluatePrPackageGate({
          ...baseInput,
          needs: {
            ...baseInput.needs,
            [gateKey]: badState,
          },
        });
        expect(gateRes.ok, `gate must reject ${gateKey}=${badState}`).toBe(false);
        expect(gateRes.errors.length).toBeGreaterThan(0);
      }
    }

    // Exhaust every combination, including successful packaging with cancelled test jobs.
    const passing = makePassingGateInput();
    for (let combination = 0; combination < 4 ** upstreamMapping.length; combination++) {
      const ctx = makeGhaContext("pull_request");
      const needs = { ...passing.needs };
      upstreamMapping.forEach(({ ghaKey, gateKey }, index) => {
        const result = JOB_RESULTS[(combination >> (2 * index)) & 3]!;
        ctx.needs[ghaKey].result = needs[gateKey] = result;
      });
      expect(evalJobIf(pack.if, ctx, packNeeds)).toBe(true);
      expect(evaluatePrPackageGate({ ...passing, needs }).ok).toBe(combination === 0);
    }
  });

  it("requires a valid plan, a real Windows build and every physical browser result", () => {
    const workflow = parseCiWorkflow();
    const pack = workflow.jobs["package-and-smoke"]!;
    const candidate = workflow.jobs["pr-package-and-smoke-candidate"]!;
    const ctx = makeGhaContext("pull_request");
    expect(evalJobIf(candidate.if, ctx, candidate.needs as string[])).toBe(true);
    ctx.needs.plan.outputs.run_package_and_smoke = "";
    ctx.needs.plan.outputs.platforms = "";
    expect(evalJobIf(pack.if, ctx, pack.needs as string[])).toBe(true);
    expect(evalJobIf(candidate.if, ctx, candidate.needs as string[])).toBe(false);
    const include = pack.strategy!.matrix.include;
    expect(include).toContain("github.event_name == 'pull_request' &&");
    expect(JSON.parse(include.match(/'(\[.*?\])'/)![1]!)).toEqual([WINDOWS_BUILD]);
    expect(include).toContain("||");
    expect(include).toContain("needs.plan.outputs.platforms");

    const base = makePassingGateInput();
    expect(evaluatePrPackageGate({
      ...base,
      plan: { ...base.plan, sharedBuilds: [{ label: "macOS arm64" }] },
    }).ok).toBe(false);
    for (const key of Object.keys(BROWSER_RESULTS)) {
      for (const badState of ["failure", "cancelled", "skipped", "", undefined]) {
        const browserResults: Record<string, string> = { ...BROWSER_RESULTS };
        if (badState === undefined) delete browserResults[key];
        else browserResults[key] = badState;
        const result = evaluatePrPackageGate({ ...base, browserResults });
        expect(result.ok, `${key}=${badState}`).toBe(false);
        expect(result.errors).toEqual([expect.stringContaining(`browser-gates.${key}:`)]);
      }
    }
    const browser = workflow.jobs["browser-gates"]!;
    expect(Object.keys(browser.outputs!).sort()).toEqual(Object.keys(BROWSER_RESULTS).sort());
    const isolated = browser.steps!.find((step) => step.id === "isolated")!;
    for (const outcome of JOB_RESULTS) {
      for (const runIsolatedStudioHost of [true, false]) {
        for (const cancelled of [true, false]) {
          const stepCtx = makeGhaContext("pull_request", { cancelled });
          stepCtx.matrix = { ...stepCtx.matrix, shard: "host-core", runIsolatedStudioHost };
          stepCtx.steps = { shard: { outcome } };
          expect(evalStepIf(isolated.if, stepCtx, outcome === "success")).toBe(
            !cancelled && runIsolatedStudioHost && (outcome === "success" || outcome === "failure"),
          );
        }
      }
    }
  });

  it("binds each playtest output to one Windows x64 part and scopes selectors to the shard step", () => {
    const browser = parseCiWorkflow().jobs["browser-gates"]!;
    for (const part of [1, 2, 3, 4]) {
      expect(browser.outputs![`playtest_${part}`]).toBe(
        `\${{ matrix.shard == 'playtest-core' && matrix.label == 'Windows x64' && matrix.playtestPart == ${part} && steps.shard.outcome || '' }}`,
      );
    }
    const shard = browser.steps!.find(step => step.id === "shard")!;
    expect(shard.env!.PRESSMAKE_PLAYTEST_CORE_SHARD_GROUPS).toBe("${{ matrix.playtestPart && '1' || '' }}");
    expect(shard.run).toContain(
      "pnpm run ${{ matrix.script }} ${{ matrix.playtestPart && format('--shard={0}/{1}', matrix.playtestPart, matrix.playtestParts) || '' }}",
    );
    expect(shard.run).toContain("runner.os == 'macOS' && (matrix.shard == 'workbench-cli' || matrix.shard == 'playtest-core') && '--no-file-parallelism'");
    expect(browser.steps!.filter(step => step.env?.PRESSMAKE_PLAYTEST_CORE_SHARD_GROUPS)).toEqual([shard]);
  });

  it("skips both candidate and package-and-smoke cleanly when not planned on PR or when workflow is cancelled", () => {
    const workflow = parseCiWorkflow();
    const candidate = workflow.jobs["pr-package-and-smoke-candidate"]!;
    const pack = workflow.jobs["package-and-smoke"]!;

    // PR with run_package_and_smoke=false (e.g., docs/light/targeted/non-packaging)
    const nonPackPr = makeGhaContext("pull_request", { runPackageAndSmoke: false });
    expect(evalJobIf(candidate.if, nonPackPr, candidate.needs as string[])).toBe(false);
    expect(evalJobIf(pack.if, nonPackPr, pack.needs as string[])).toBe(false);

    // Cancelled PR workflow run
    const cancelledPr = makeGhaContext("pull_request", { cancelled: true });
    expect(evalJobIf(candidate.if, cancelledPr, candidate.needs as string[])).toBe(false);
    expect(evalJobIf(pack.if, cancelledPr, pack.needs as string[])).toBe(false);
  });

  it("preserves original serial package-and-smoke behavior on push, release tags, and workflow_dispatch", () => {
    const workflow = parseCiWorkflow();
    const candidate = workflow.jobs["pr-package-and-smoke-candidate"]!;
    const pack = workflow.jobs["package-and-smoke"]!;
    const packNeeds = pack.needs as string[];

    for (const eventName of ["push", "workflow_dispatch", "schedule"] as const) {
      const happyCtx = makeGhaContext(eventName);
      // PR candidate must NEVER run on non-PR events.
      expect(evalJobIf(candidate.if, happyCtx, candidate.needs as string[]), eventName).toBe(false);
      // Serial package-and-smoke runs when all upstream jobs succeeded and candidate was skipped.
      expect(evalJobIf(pack.if, happyCtx, packNeeds), eventName).toBe(true);

      // On non-PR events, any failed/cancelled/unexpectedly skipped upstream job skips serial package-and-smoke.
      for (const upstream of ["shared-build", "unit-and-typecheck", "browser-gates", "blender-seatbelt"] as const) {
        for (const badState of ["failure", "cancelled", "skipped"] as const) {
          const badCtx = makeGhaContext(eventName, { needs: { [upstream]: badState } });
          expect(
            evalJobIf(pack.if, badCtx, packNeeds),
            `${eventName} with ${upstream}=${badState}`,
          ).toBe(false);
        }
      }

      // Non-PR steps run and PR summary steps do NOT run.
      const prSteps = (pack.steps ?? []).filter((s) => s.if?.includes("github.event_name == 'pull_request'"));
      const nonPrPackStep = (pack.steps ?? []).find((s) => s.run?.includes("pack:dist:prebuilt"))!;
      const nonPrWinSmokeStep = (pack.steps ?? []).find((s) => s.name?.includes("Verify Windows NSIS"))!;
      const nonPrMacSmokeStep = (pack.steps ?? []).find((s) => s.name?.includes("Verify installed macOS"))!;
      for (const s of prSteps) {
        expect(evalStepIf(s.if, happyCtx, true), `${eventName}:${s.name}`).toBe(false);
      }
      expect(evalStepIf(nonPrPackStep.if, happyCtx, true), eventName).toBe(true);
      expect(evalStepIf(nonPrWinSmokeStep.if, happyCtx, true), eventName).toBe(true);
      expect(evalStepIf(nonPrMacSmokeStep.if, happyCtx, true), eventName).toBe(false);
    }
  });

  it("rejects candidate SHA, artifact, digest, tamper, target, and smoke receipt mismatches", () => {
    const base = makePassingGateInput();
    expect(evaluatePrPackageGate(base).ok).toBe(true);

    expect(
      evaluatePrPackageGate({
        ...base,
        candidate: { ...base.candidate, verifiedSha: "0".repeat(40) },
      }).ok,
    ).toBe(false);

    expect(
      evaluatePrPackageGate({
        ...base,
        candidate: { ...base.candidate, verifiedBuildArtifact: `${VALID_ARTIFACT}-wrong` },
      }).ok,
    ).toBe(false);

    expect(
      evaluatePrPackageGate({
        ...base,
        candidate: { ...base.candidate, verifiedDistSha256: "a".repeat(64) },
      }).ok,
    ).toBe(false);

    expect(
      evaluatePrPackageGate({
        ...base,
        sharedBuildDigest: {
          distSha256File: VALID_DIST_SHA256,
          actualDistTarSha256: "b".repeat(64),
        },
      }).ok,
    ).toBe(false);

    expect(
      evaluatePrPackageGate({
        ...base,
        sharedBuildDigest: null,
      }).ok,
    ).toBe(false);

    expect(
      evaluatePrPackageGate({
        ...base,
        candidate: { ...base.candidate, verifiedSmokePassed: "false" },
      }).ok,
    ).toBe(false);

    expect(
      evaluatePrPackageGate({
        ...base,
        matrixLabel: "macOS arm64",
        matrixPlatform: "macos",
      }).ok,
    ).toBe(false);
  });

  it("executes CLI end-to-end against real dist.tgz/dist.sha256 files and exits non-zero on failure", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "pm-pr-gate-"));
    tempDirs.push(tmp);
    const buildDir = path.join(tmp, "shared-build");
    const summaryPath = path.join(tmp, "summary.md");
    const tarBytes = Buffer.from("synthetic-shared-build-tarball-content");
    const digest = createHash("sha256").update(tarBytes).digest("hex");

    writeFileSync(summaryPath, "");
    const fsBuildDir = mkdtempSync(path.join(tmp, "dist-"));
    writeFileSync(path.join(fsBuildDir, "dist.tgz"), tarBytes);
    writeFileSync(path.join(fsBuildDir, "dist.sha256"), `${digest}\n`);

    const baseEnv: Record<string, string> = {
      EVENT_NAME: "pull_request",
      EXPECTED_SHA: VALID_SHA,
      MATRIX_LABEL: "Windows x64",
      MATRIX_PLATFORM: "windows",
      PLAN_RESULT: "success",
      SHARED_BUILD_RESULT: "success",
      UNIT_RESULT: "success",
      BROWSER_GATES_RESULT: "success",
      BLENDER_SEATBELT_RESULT: "success",
      CANDIDATE_RESULT: "success",
      RUN_UNIT: "true",
      RUN_BROWSER_GATES: "true",
      RUN_PACKAGE_AND_SMOKE: "true",
      SHARED_BUILDS_JSON: JSON.stringify([WINDOWS_BUILD]),
      SHARED_LABELS_JSON: JSON.stringify(["Windows x64"]),
      BROWSER_RESULTS_JSON: JSON.stringify(BROWSER_RESULTS),
      EXPECTED_BUILD_ARTIFACT: VALID_ARTIFACT,
      CANDIDATE_VERIFIED_SHA: VALID_SHA,
      CANDIDATE_VERIFIED_DIST_SHA256: digest,
      CANDIDATE_VERIFIED_BUILD_ARTIFACT: VALID_ARTIFACT,
      CANDIDATE_VERIFIED_PLATFORM: "windows",
      CANDIDATE_VERIFIED_LABEL: "Windows x64",
      CANDIDATE_VERIFIED_SMOKE_PASSED: "true",
      SHARED_BUILD_DIR: fsBuildDir,
      GITHUB_STEP_SUMMARY: summaryPath,
    };

    const scriptPath = path.resolve(".github/scripts/verify-pr-package-gate.mjs");
    const passRun = spawnSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      env: { ...process.env, ...baseEnv },
    });
    expect(passRun.status, `${passRun.stdout}\n${passRun.stderr}`).toBe(0);
    expect(readFileSync(summaryPath, "utf8")).toContain("PASSED");

    // Upstream unit failure MUST exit 1 even when candidate passed and digest matched.
    const unitFailRun = spawnSync(process.execPath, [scriptPath], {
      encoding: "utf8",
      env: { ...process.env, ...baseEnv, UNIT_RESULT: "failure" },
    });
    expect(unitFailRun.status).toBe(1);
    expect(unitFailRun.stderr).toContain("needs.unit-and-typecheck");

    for (const flag of ["", "false", "invalid"]) {
      for (const overrides of [
        { RUN_UNIT: flag, UNIT_RESULT: "skipped" },
        { RUN_BROWSER_GATES: flag, BROWSER_GATES_RESULT: "skipped" },
        { RUN_UNIT: flag, RUN_BROWSER_GATES: flag, UNIT_RESULT: "skipped",
          BROWSER_GATES_RESULT: "skipped", BLENDER_SEATBELT_RESULT: "skipped" },
      ]) {
        expect(evaluatePrPackageGateFromEnv({ ...baseEnv, ...overrides }).ok).toBe(false);
      }
    }
    expect(evaluatePrPackageGateFromEnv({ ...baseEnv, BROWSER_RESULTS_JSON: "{}" }).ok).toBe(false);

    // Missing build dir MUST exit 1.
    const missingDirRes = evaluatePrPackageGateFromEnv({
      ...baseEnv,
      SHARED_BUILD_DIR: buildDir,
    });
    expect(missingDirRes.ok).toBe(false);

    // Invalid JSON env MUST exit 1.
    const badJsonRes = evaluatePrPackageGateFromEnv({
      ...baseEnv,
      BROWSER_RESULTS_JSON: "{not-json",
    });
    expect(badJsonRes.ok).toBe(false);
    expect(badJsonRes.errors.some((e) => e.includes("BROWSER_RESULTS_JSON"))).toBe(true);
  });
});
