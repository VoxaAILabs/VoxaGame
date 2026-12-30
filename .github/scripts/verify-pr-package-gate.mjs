import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SHA1_HEX_RE = /^[0-9a-f]{40}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

// Packaging PRs always run the full core matrix. A matrix result alone cannot
// demonstrate that every physical shard and the isolated test actually ran.
const REQUIRED_BROWSER_RESULTS = [
  "host_1", "host_2", "host_3", "host_4", "isolated",
  "playtest_1", "playtest_2", "playtest_3", "playtest_4",
  "workbench", "templates", "e2e", "mobile",
];

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function normalizeJobResult(value) {
  return String(value ?? "").trim().toLowerCase();
}

function parseJsonEnv(raw, fieldName, parseErrors) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    parseErrors.push(
      `Failed to parse ${fieldName} as JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export function readSharedBuildDigest(sharedBuildDir) {
  if (!sharedBuildDir) {
    return null;
  }
  const tarPath = path.join(sharedBuildDir, "dist.tgz");
  const shaPath = path.join(sharedBuildDir, "dist.sha256");
  if (!existsSync(tarPath) || !existsSync(shaPath)) {
    return {
      distSha256File: existsSync(shaPath) ? readFileSync(shaPath, "utf8").trim() : null,
      actualDistTarSha256: existsSync(tarPath) ? sha256File(tarPath) : null,
    };
  }
  return {
    distSha256File: readFileSync(shaPath, "utf8").trim(),
    actualDistTarSha256: sha256File(tarPath),
  };
}

export function evaluatePrPackageGate(input) {
  const errors = [];
  const checks = [];

  function record(name, ok, detail) {
    checks.push({ name, ok, detail });
    if (!ok) {
      errors.push(`${name}: ${detail}`);
    }
  }

  const eventName = String(input?.eventName ?? "").trim();
  record(
    "event",
    eventName === "pull_request",
    eventName === "pull_request"
      ? "pull_request"
      : `expected "pull_request", got "${eventName || "(empty)"}"`,
  );

  const matrixLabel = String(input?.matrixLabel ?? "").trim();
  const matrixPlatform = String(input?.matrixPlatform ?? "").trim();
  const targetOk = matrixLabel === "Windows x64" && matrixPlatform === "windows";
  record(
    "target",
    targetOk,
    targetOk
      ? `${matrixLabel} (${matrixPlatform})`
      : `expected "Windows x64" / "windows", got "${matrixLabel || "(empty)"}" / "${matrixPlatform || "(empty)"}"`,
  );

  const githubSha = String(input?.githubSha ?? "").trim();
  record(
    "github.sha",
    SHA1_HEX_RE.test(githubSha),
    SHA1_HEX_RE.test(githubSha)
      ? githubSha
      : `expected 40-hex commit SHA, got "${githubSha || "(empty)"}"`,
  );

  const plan = input?.plan ?? {};
  const needs = input?.needs ?? {};
  for (const [flag, value] of [
    ["run_package_and_smoke", plan.runPackageAndSmoke],
    ["run_unit_and_typecheck", plan.runUnitAndTypecheck],
    ["run_browser_gates", plan.runBrowserGates],
  ]) {
    record(`plan.${flag}`, value === true, value === true ? "true" : "missing or disabled");
  }

  const sharedLabels = Array.isArray(plan.sharedLabels) ? plan.sharedLabels : [];
  const sharedBuilds = Array.isArray(plan.sharedBuilds) ? plan.sharedBuilds : [];
  const winSharedBuildPlanned = sharedLabels.includes("Windows x64") &&
    sharedBuilds.some((entry) => entry?.label === "Windows x64" &&
      entry.platform === "windows" && entry.os === "windows-latest");
  record(
    "plan.shared_build(Windows x64)",
    winSharedBuildPlanned,
    winSharedBuildPlanned ? "planned" : "Windows x64 missing from shared_builds or shared_labels",
  );

  function requireSuccess(name, value) {
    const result = normalizeJobResult(value);
    record(name, result === "success",
      result === "success" ? result : `expected "success", got "${result || "(empty)"}"`);
  }

  requireSuccess("needs.plan", needs.plan);
  requireSuccess("needs.shared-build", needs.sharedBuild);
  requireSuccess("needs.unit-and-typecheck", needs.unitAndTypecheck);
  requireSuccess("needs.browser-gates", needs.browserGates);
  requireSuccess("needs.blender-seatbelt", needs.blenderSeatbelt);
  requireSuccess("needs.pr-package-and-smoke-candidate", needs.prPackageAndSmokeCandidate);
  for (const key of REQUIRED_BROWSER_RESULTS) {
    requireSuccess(`browser-gates.${key}`, input?.browserResults?.[key]);
  }

  const candidate = input?.candidate ?? {};
  const verifiedSmokePassed = String(candidate.verifiedSmokePassed ?? "").trim();
  record(
    "candidate.verified_smoke_passed",
    verifiedSmokePassed === "true",
    verifiedSmokePassed === "true"
      ? "true"
      : `expected "true", got "${verifiedSmokePassed || "(empty)"}"`,
  );

  const verifiedSha = String(candidate.verifiedSha ?? "").trim();
  const shaMatches = SHA1_HEX_RE.test(githubSha) && verifiedSha.toLowerCase() === githubSha.toLowerCase();
  record(
    "candidate.verified_sha",
    shaMatches,
    shaMatches
      ? verifiedSha
      : `expected "${githubSha || "(valid sha)"}", got "${verifiedSha || "(empty)"}"`,
  );

  const verifiedPlatform = String(candidate.verifiedPlatform ?? "").trim();
  const verifiedLabel = String(candidate.verifiedLabel ?? "").trim();
  const candidateTargetOk = verifiedPlatform === "windows" && verifiedLabel === "Windows x64";
  record(
    "candidate.target",
    candidateTargetOk,
    candidateTargetOk
      ? `${verifiedLabel} (${verifiedPlatform})`
      : `expected "Windows x64" / "windows", got "${verifiedLabel || "(empty)"}" / "${verifiedPlatform || "(empty)"}"`,
  );

  const expectedArtifact = String(input?.expectedBuildArtifact ?? "").trim();
  const verifiedArtifact = String(candidate.verifiedBuildArtifact ?? "").trim();
  const artifactMatches = Boolean(expectedArtifact) && verifiedArtifact === expectedArtifact;
  record(
    "candidate.verified_build_artifact",
    artifactMatches,
    artifactMatches
      ? verifiedArtifact
      : `expected "${expectedArtifact || "(non-empty)"}", got "${verifiedArtifact || "(empty)"}"`,
  );

  const verifiedDistSha256 = String(candidate.verifiedDistSha256 ?? "").trim().toLowerCase();
  record(
    "candidate.verified_dist_sha256_format",
    SHA256_HEX_RE.test(verifiedDistSha256),
    SHA256_HEX_RE.test(verifiedDistSha256)
      ? verifiedDistSha256
      : `expected 64-hex SHA-256, got "${verifiedDistSha256 || "(empty)"}"`,
  );

  const digest = input?.sharedBuildDigest;
  const distSha256File = String(digest?.distSha256File ?? "").trim().toLowerCase();
  const actualDistTarSha256 = String(digest?.actualDistTarSha256 ?? "").trim().toLowerCase();
  const sharedDigestValid =
    SHA256_HEX_RE.test(distSha256File) &&
    SHA256_HEX_RE.test(actualDistTarSha256) &&
    distSha256File === actualDistTarSha256;
  record(
    "shared-build.dist_integrity",
    sharedDigestValid,
    sharedDigestValid
      ? actualDistTarSha256
      : `dist.tgz (${actualDistTarSha256 || "missing"}) did not match dist.sha256 (${distSha256File || "missing"})`,
  );

  const digestBindingMatches =
    sharedDigestValid &&
    SHA256_HEX_RE.test(verifiedDistSha256) &&
    verifiedDistSha256 === actualDistTarSha256;
  record(
    "candidate.dist_sha256_binding",
    digestBindingMatches,
    digestBindingMatches
      ? `matches shared-build (${actualDistTarSha256})`
      : `candidate (${verifiedDistSha256 || "missing"}) !== shared-build (${actualDistTarSha256 || "missing"})`,
  );

  return {
    ok: errors.length === 0,
    errors,
    checks,
  };
}

export function formatPrPackageGateSummaryMarkdown(result) {
  const lines = [
    "### PR Desktop Package & Smoke Gate Verification",
    "",
    `- **Status**: ${result.ok ? "PASSED" : "FAILED"}`,
    "",
    "| Check | Result | Details |",
    "| :--- | :--- | :--- |",
  ];
  for (const check of result.checks) {
    lines.push(`| \`${check.name}\` | ${check.ok ? "PASS" : "FAIL"} | ${check.detail} |`);
  }
  return `${lines.join("\n")}\n`;
}

export function evaluatePrPackageGateFromEnv(env = process.env) {
  const parseErrors = [];
  const sharedBuilds = parseJsonEnv(env.SHARED_BUILDS_JSON, "SHARED_BUILDS_JSON", parseErrors);
  const sharedLabels = parseJsonEnv(env.SHARED_LABELS_JSON, "SHARED_LABELS_JSON", parseErrors);
  const browserResults = parseJsonEnv(env.BROWSER_RESULTS_JSON, "BROWSER_RESULTS_JSON", parseErrors);

  const sharedBuildDigest = readSharedBuildDigest(env.SHARED_BUILD_DIR || "");

  const result = evaluatePrPackageGate({
    eventName: env.EVENT_NAME || "",
    githubSha: env.EXPECTED_SHA || env.GITHUB_SHA || "",
    matrixLabel: env.MATRIX_LABEL || "",
    matrixPlatform: env.MATRIX_PLATFORM || "",
    plan: {
      runUnitAndTypecheck: env.RUN_UNIT === "true",
      runBrowserGates: env.RUN_BROWSER_GATES === "true",
      runPackageAndSmoke: env.RUN_PACKAGE_AND_SMOKE === "true",
      sharedBuilds,
      sharedLabels,
    },
    browserResults,
    needs: {
      plan: env.PLAN_RESULT || "",
      sharedBuild: env.SHARED_BUILD_RESULT || "",
      unitAndTypecheck: env.UNIT_RESULT || "",
      browserGates: env.BROWSER_GATES_RESULT || "",
      blenderSeatbelt: env.BLENDER_SEATBELT_RESULT || "",
      prPackageAndSmokeCandidate: env.CANDIDATE_RESULT || "",
    },
    expectedBuildArtifact: env.EXPECTED_BUILD_ARTIFACT || "",
    candidate: {
      verifiedSha: env.CANDIDATE_VERIFIED_SHA || "",
      verifiedDistSha256: env.CANDIDATE_VERIFIED_DIST_SHA256 || "",
      verifiedBuildArtifact: env.CANDIDATE_VERIFIED_BUILD_ARTIFACT || "",
      verifiedPlatform: env.CANDIDATE_VERIFIED_PLATFORM || "",
      verifiedLabel: env.CANDIDATE_VERIFIED_LABEL || "",
      verifiedSmokePassed: env.CANDIDATE_VERIFIED_SMOKE_PASSED || "",
    },
    sharedBuildDigest,
  });

  if (parseErrors.length > 0) {
    const combinedChecks = [
      ...parseErrors.map((detail) => ({ name: "env.json_parse", ok: false, detail })),
      ...result.checks,
    ];
    return {
      ok: false,
      errors: [...parseErrors, ...result.errors],
      checks: combinedChecks,
    };
  }
  return result;
}

function main() {
  const result = evaluatePrPackageGateFromEnv(process.env);
  const markdown = formatPrPackageGateSummaryMarkdown(result);
  process.stdout.write(markdown);

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  }

  if (!result.ok) {
    for (const error of result.errors) {
      process.stderr.write(`::error::${error}\n`);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
