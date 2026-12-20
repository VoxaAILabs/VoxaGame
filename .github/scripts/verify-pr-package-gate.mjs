import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SHA1_HEX_RE = /^[0-9a-f]{40}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export function isBlenderSeatbeltPlanned({ runUnitAndTypecheck, browserShards }) {
  return (
    Boolean(runUnitAndTypecheck) ||
    (Array.isArray(browserShards) && browserShards.some((entry) => entry?.shard === "host-core"))
  );
}

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function normalizeJobResult(value) {
  return String(value ?? "").trim().toLowerCase();
}

function parseBoolFlag(value) {
  return String(value ?? "").trim().toLowerCase() === "true";
}

function parseJsonArrayEnv(raw, fieldName, parseErrors) {
  if (raw === undefined || raw === "") {
    parseErrors.push(`Missing required JSON array environment variable ${fieldName}.`);
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      parseErrors.push(`${fieldName} must be a JSON array.`);
      return [];
    }
    return parsed;
  } catch (error) {
    parseErrors.push(
      `Failed to parse ${fieldName} as JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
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
  const planResult = normalizeJobResult(needs.plan);
  record(
    "needs.plan",
    planResult === "success",
    planResult === "success" ? "success" : `expected "success", got "${planResult || "(empty)"}"`,
  );

  const runPackageAndSmoke = Boolean(plan.runPackageAndSmoke);
  record(
    "plan.run_package_and_smoke",
    runPackageAndSmoke,
    runPackageAndSmoke ? "true" : 'expected "true", got "false"',
  );

  const sharedLabels = Array.isArray(plan.sharedLabels) ? plan.sharedLabels : [];
  const sharedBuilds = Array.isArray(plan.sharedBuilds) ? plan.sharedBuilds : [];
  const winSharedBuildPlanned =
    sharedBuilds.length > 0 && sharedLabels.includes("Windows x64");
  record(
    "plan.shared_build(Windows x64)",
    winSharedBuildPlanned,
    winSharedBuildPlanned
      ? `planned (${sharedLabels.join(", ")})`
      : `expected Windows x64 in shared_builds/shared_labels, got [${sharedLabels.join(", ")}]`,
  );

  const sharedBuildResult = normalizeJobResult(needs.sharedBuild);
  record(
    "needs.shared-build",
    sharedBuildResult === "success",
    sharedBuildResult === "success"
      ? "success"
      : `expected "success", got "${sharedBuildResult || "(empty)"}" (unexpected skip/failure/cancel is forbidden)`,
  );

  const expectedUnitResult = plan.runUnitAndTypecheck ? "success" : "skipped";
  const unitResult = normalizeJobResult(needs.unitAndTypecheck);
  record(
    "needs.unit-and-typecheck",
    unitResult === expectedUnitResult,
    unitResult === expectedUnitResult
      ? unitResult
      : `expected "${expectedUnitResult}", got "${unitResult || "(empty)"}"`,
  );

  const expectedBrowserResult = plan.runBrowserGates ? "success" : "skipped";
  const browserResult = normalizeJobResult(needs.browserGates);
  record(
    "needs.browser-gates",
    browserResult === expectedBrowserResult,
    browserResult === expectedBrowserResult
      ? browserResult
      : `expected "${expectedBrowserResult}", got "${browserResult || "(empty)"}"`,
  );

  const blenderPlanned = isBlenderSeatbeltPlanned({
    runUnitAndTypecheck: plan.runUnitAndTypecheck,
    browserShards: plan.browserShards,
  });
  const expectedBlenderResult = blenderPlanned ? "success" : "skipped";
  const blenderResult = normalizeJobResult(needs.blenderSeatbelt);
  record(
    "needs.blender-seatbelt",
    blenderResult === expectedBlenderResult,
    blenderResult === expectedBlenderResult
      ? blenderResult
      : `expected "${expectedBlenderResult}", got "${blenderResult || "(empty)"}"`,
  );

  const candidateResult = normalizeJobResult(needs.prPackageAndSmokeCandidate);
  record(
    "needs.pr-package-and-smoke-candidate",
    candidateResult === "success",
    candidateResult === "success"
      ? "success"
      : `expected "success", got "${candidateResult || "(empty)"}"`,
  );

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
  const sharedBuilds = parseJsonArrayEnv(env.SHARED_BUILDS_JSON, "SHARED_BUILDS_JSON", parseErrors);
  const sharedLabels = parseJsonArrayEnv(env.SHARED_LABELS_JSON, "SHARED_LABELS_JSON", parseErrors);
  const browserShards = parseJsonArrayEnv(env.BROWSER_SHARDS_JSON, "BROWSER_SHARDS_JSON", parseErrors);

  const sharedBuildDigest = readSharedBuildDigest(env.SHARED_BUILD_DIR || "");

  const result = evaluatePrPackageGate({
    eventName: env.EVENT_NAME || "",
    githubSha: env.EXPECTED_SHA || env.GITHUB_SHA || "",
    matrixLabel: env.MATRIX_LABEL || "",
    matrixPlatform: env.MATRIX_PLATFORM || "",
    plan: {
      runUnitAndTypecheck: parseBoolFlag(env.RUN_UNIT),
      runBrowserGates: parseBoolFlag(env.RUN_BROWSER_GATES),
      runPackageAndSmoke: parseBoolFlag(env.RUN_PACKAGE_AND_SMOKE),
      sharedBuilds,
      sharedLabels,
      browserShards,
    },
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
