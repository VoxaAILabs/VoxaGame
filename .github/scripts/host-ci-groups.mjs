import path from "node:path";

export const HOST_CORE_SHARD_ENV_VAR = "PRESSMAKE_HOST_CORE_SHARD_GROUPS";
export const HOST_CORE_SHARD_COUNT = 4;
export const HOST_CORE_ISOLATED_TEST_FILE = "packages/studio-host/src/studio-host.test.ts";
export const HOST_CORE_ISOLATED_SHARD_INDEX = 2;
export const HOST_CORE_FALLBACK_SHARD_INDEX = 4;

const HOST_TEST_PREFIX = "packages/studio-host/";
const HOST_TEST_SUFFIX = ".test.ts";

export const HOST_CORE_EXCLUDED_TEST_FILES = Object.freeze([
  "packages/studio-host/src/m9-templates.test.ts",
  "packages/studio-host/src/m9-toy-warehouse-night-race.test.ts",
  "packages/studio-host/src/session/phase1-e2e-real.test.ts",
  "packages/studio-host/src/curated-3d-art-recipe.test.ts",
]);

const HOST_CORE_EXCLUDED_SET = new Set(HOST_CORE_EXCLUDED_TEST_FILES);

// Frozen 4-shard timing-balanced assignment for Windows x64 host-core CI.
// Shard 1 isolates wave3e-production-wiring; shard 2 holds all 8 real-browser
// host tests (including the separately isolated studio-host.test.ts) plus
// balanced mixed/light tests; shards 3 and 4 balance the remaining files.
// Any newly added uncalibrated packages/studio-host/**/*.test.ts file safely
// falls into shard 4 with a calibration warning so tests are never dropped.
export const HOST_CORE_SHARD_GROUPS = Object.freeze({
  1: Object.freeze([
    "packages/studio-host/src/wave3e-production-wiring.test.ts",
  ]),
  2: Object.freeze([
    "packages/studio-host/src/m8-offline.test.ts",
    "packages/studio-host/src/play-session-host.test.ts",
    "packages/studio-host/src/share/lan-feedback-e2e.test.ts",
    "packages/studio-host/src/single-file-export.test.ts",
    "packages/studio-host/src/studio-host.test.ts",
    "packages/studio-host/src/verification/browser-verification-adapter.test.ts",
    "packages/studio-host/src/verification/host-verification-bridge.test.ts",
    "packages/studio-host/src/zip-import-map.test.ts",
    "packages/studio-host/src/session/draft-generation.test.ts",
    "packages/studio-host/src/session/slot-restore.test.ts",
    "packages/studio-host/src/m11-3d-playable.test.ts",
    "packages/studio-host/src/session/post-commit-draft-handoff.test.ts",
    "packages/studio-host/src/host/ui-skin-ops.test.ts",
    "packages/studio-host/src/creator-chat-boundary.test.ts",
    "packages/studio-host/src/local-rule-puzzle-host.test.ts",
    "packages/studio-host/src/phase5-brief-fidelity.test.ts",
    "packages/studio-host/src/host/creation-job-ops.test.ts",
    "packages/studio-host/src/dev-preview.test.ts",
    "packages/studio-host/src/m8-export.test.ts",
    "packages/studio-host/src/host/prepare-original-telemetry.test.ts",
    "packages/studio-host/src/host/cold-playtest-recovery.test.ts",
    "packages/studio-host/src/session/bridge-distribution.test.ts",
    "packages/studio-host/src/host/asset-ops-autorig.test.ts",
    "packages/studio-host/src/session/recovery-cleanup.test.ts",
    "packages/studio-host/src/deploy/deploy.test.ts",
    "packages/studio-host/src/session/compilation-waiters.test.ts",
    "packages/studio-host/src/deploy/pressmake-cloud.test.ts",
    "packages/studio-host/src/actor-pipeline.integration.test.ts",
    "packages/studio-host/src/zip-import-timing.test.ts",
    "packages/studio-host/src/revision-diff.test.ts",
    "packages/studio-host/src/host/turn-helpers/refinement-decision.test.ts",
    "packages/studio-host/src/credentials.test.ts",
    "packages/studio-host/src/host/host-helpers.test.ts",
    "packages/studio-host/src/host/creator-chat-session.test.ts",
    "packages/studio-host/src/host/local-3d-recipe.test.ts",
    "packages/studio-host/src/host/share-publisher.test.ts",
    "packages/studio-host/src/host/live-progress.test.ts",
    "packages/studio-host/src/host/turn-helpers/creation-metering.test.ts",
  ]),
  3: Object.freeze([
    "packages/studio-host/src/m7-workshop.test.ts",
    "packages/studio-host/src/host/local-3d-ops.test.ts",
    "packages/studio-host/src/host/turn-restore.test.ts",
    "packages/studio-host/src/project-extensions.test.ts",
    "packages/studio-host/src/session/compilation-receipt-integration.test.ts",
    "packages/studio-host/src/director/creation-job.test.ts",
    "packages/studio-host/src/session/slot-install.test.ts",
    "packages/studio-host/src/session/named-checkpoints.test.ts",
    "packages/studio-host/src/session/session-asset-adoption-router.test.ts",
    "packages/studio-host/src/session/phase1-review.test.ts",
    "packages/studio-host/src/host/creator-distribution.test.ts",
    "packages/studio-host/src/session/phase1-acceptance.test.ts",
    "packages/studio-host/src/godot-editor-noise.test.ts",
    "packages/studio-host/src/verification/desktop-browser-transport.test.ts",
    "packages/studio-host/src/host/turn-helpers/candidate-build.test.ts",
    "packages/studio-host/src/session/recovery-owner.test.ts",
    "packages/studio-host/src/host-preview-cache.test.ts",
    "packages/studio-host/src/session/mirror-recovery.test.ts",
    "packages/studio-host/src/verification/visual-critic.test.ts",
    "packages/studio-host/src/host/turn-helpers/playtest-evidence.test.ts",
    "packages/studio-host/src/session/draft-config-mirror.test.ts",
    "packages/studio-host/src/host/studio-ux-ops.test.ts",
    "packages/studio-host/src/session/legacy-input.test.ts",
    "packages/studio-host/src/director/fast-first-playable-director.test.ts",
    "packages/studio-host/src/share/stateful-share-feedback.test.ts",
    "packages/studio-host/src/session/durable-draft-reads.test.ts",
    "packages/studio-host/src/verification/verification-scheduler.test.ts",
    "packages/studio-host/src/model-slot-fit.test.ts",
    "packages/studio-host/src/host/turn-helpers/experience-review.test.ts",
    "packages/studio-host/src/host/turn-helpers/asset-review.test.ts",
    "packages/studio-host/src/verification/qualification-report.test.ts",
    "packages/studio-host/src/host/turn-helpers/refinement-tools.test.ts",
    "packages/studio-host/src/engine-plugins.test.ts",
    "packages/studio-host/src/host/interrupted-chat-history.test.ts",
  ]),
  4: Object.freeze([
    "packages/studio-host/src/session/draft-writers.test.ts",
    "packages/studio-host/src/turn-speed-reuse.test.ts",
    "packages/studio-host/src/m10-skills-artbible.test.ts",
    "packages/studio-host/src/host/author-crash.test.ts",
    "packages/studio-host/src/host/turn-helpers/live-growth-watcher.test.ts",
    "packages/studio-host/src/session/publication-order.test.ts",
    "packages/studio-host/src/host/asset-import-paths.test.ts",
    "packages/studio-host/src/m4-studio.test.ts",
    "packages/studio-host/src/session/host-asset-adoption.test.ts",
    "packages/studio-host/src/session/asset-slot-ownership.test.ts",
    "packages/studio-host/src/wave-b-wire.test.ts",
    "packages/studio-host/src/enhance-prompt.test.ts",
    "packages/studio-host/src/verification/evolution-regression.test.ts",
    "packages/studio-host/src/session/creator-session-fault.test.ts",
    "packages/studio-host/src/host/ambientcg-pbr-ops.test.ts",
    "packages/studio-host/src/wave4-host.test.ts",
    "packages/studio-host/src/session/config-isolation.test.ts",
    "packages/studio-host/src/host/cloud-cover.test.ts",
    "packages/studio-host/src/share/lan-network.test.ts",
    "packages/studio-host/src/session/event-journal.test.ts",
    "packages/studio-host/src/session/recovery-independence.test.ts",
    "packages/studio-host/src/director/director-async-media-bridge.test.ts",
    "packages/studio-host/src/session/incremental-module-compiler.test.ts",
    "packages/studio-host/src/session/reservation.test.ts",
    "packages/studio-host/src/director/asset-production-jobs.test.ts",
    "packages/studio-host/src/export-targets/export-targets.test.ts",
    "packages/studio-host/src/rpc.test.ts",
    "packages/studio-host/src/share/lan-feedback-server.test.ts",
    "packages/studio-host/src/host/turn-helpers/agent-turn-shots.test.ts",
    "packages/studio-host/src/host/original-idea.test.ts",
    "packages/studio-host/src/director/stage-model-router.test.ts",
    "packages/studio-host/src/host/turn-helpers/refinement-performance.test.ts",
    "packages/studio-host/src/host/turn-helpers/surface-feedback.test.ts",
    "packages/studio-host/src/host/onboarding-capabilities.test.ts",
    "packages/studio-host/src/director/iteration-plan.test.ts",
    "packages/studio-host/src/host/revision-origin.test.ts",
    "packages/studio-host/src/verification/action-frames-coverage.test.ts",
  ]),
});

function stripLeadingDotSlash(value) {
  let out = value;
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  return out;
}

function isInHostTestScope(normalizedPath) {
  return (
    normalizedPath.startsWith(HOST_TEST_PREFIX) &&
    normalizedPath.endsWith(HOST_TEST_SUFFIX) &&
    !normalizedPath.split("/").includes("..") &&
    !normalizedPath.includes("\\")
  );
}

export function isHostCoreShardGroupsEnabled(env = process.env) {
  const raw = env?.[HOST_CORE_SHARD_ENV_VAR];
  if (raw === undefined || raw === "" || raw === "0") {
    return false;
  }
  if (raw === "1") {
    return true;
  }
  throw new Error(
    `Invalid ${HOST_CORE_SHARD_ENV_VAR} value "${raw}". Expected "1" to enable host-core shard groups, or unset/"0" to disable.`,
  );
}

export function assertValidShardSpec(shard) {
  if (!shard || typeof shard !== "object") {
    throw new Error(
      `Missing shard specification. Expected { index: 1..${HOST_CORE_SHARD_COUNT}, count: ${HOST_CORE_SHARD_COUNT} }.`,
    );
  }
  const { index, count } = shard;
  if (!Number.isInteger(count) || count !== HOST_CORE_SHARD_COUNT) {
    throw new Error(
      `Invalid host-core shard count ${String(count)}. Expected exactly ${HOST_CORE_SHARD_COUNT}.`,
    );
  }
  if (!Number.isInteger(index) || index < 1 || index > HOST_CORE_SHARD_COUNT) {
    throw new Error(
      `Invalid host-core shard index ${String(index)}. Expected an integer between 1 and ${HOST_CORE_SHARD_COUNT}.`,
    );
  }
  return { index, count };
}

export function parseShardCliArg(argv = process.argv) {
  if (!Array.isArray(argv)) {
    throw new Error("Expected process argv array when parsing --shard.");
  }
  const matches = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? "");
    if (arg === "--") {
      break;
    }
    if (arg === "--shard") {
      const next = argv[i + 1];
      if (typeof next !== "string" || !next || next.startsWith("-")) {
        throw new Error(
          `${HOST_CORE_SHARD_ENV_VAR}=1 requires a value after --shard (expected --shard=<1..${HOST_CORE_SHARD_COUNT}>/${HOST_CORE_SHARD_COUNT}).`,
        );
      }
      matches.push(next);
      i += 1;
    } else if (arg.startsWith("--shard=")) {
      matches.push(arg.slice("--shard=".length));
    }
  }

  if (matches.length === 0) {
    throw new Error(
      `${HOST_CORE_SHARD_ENV_VAR}=1 requires an explicit --shard=<1..${HOST_CORE_SHARD_COUNT}>/${HOST_CORE_SHARD_COUNT} CLI option before any "--" separator.`,
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `${HOST_CORE_SHARD_ENV_VAR}=1 received multiple --shard options (${matches.join(", ")}). Pass exactly one.`,
    );
  }

  const rawValue = matches[0];
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(rawValue);
  if (!match) {
    throw new Error(
      `Invalid --shard value "${rawValue}". Expected "<index>/${HOST_CORE_SHARD_COUNT}" with index in 1..${HOST_CORE_SHARD_COUNT}.`,
    );
  }

  return assertValidShardSpec({
    index: Number(match[1]),
    count: Number(match[2]),
  });
}

export function normalizeHostTestPath(rawPath, repoRoot = "") {
  if (typeof rawPath !== "string") {
    throw new Error(`Expected host-core test path string, received ${typeof rawPath}.`);
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error("Host-core test path must not be empty.");
  }

  const file = trimmed.replaceAll("\\", "/");
  const root = String(repoRoot).trim().replaceAll("\\", "/");
  const windows = /^(?:[A-Za-z]:|\/\/)/;
  if (windows.test(file) || file.startsWith("/")) {
    // Never resolve a drive-relative path against the process working directory.
    if (!root || windows.test(root) !== windows.test(file)) return file;
    const paths = windows.test(file) ? path.win32 : path.posix;
    if (!paths.isAbsolute(root) || !paths.isAbsolute(file)) return file;
    const relative = paths.relative(root, file).replaceAll("\\", "/");
    if (relative === ".." || relative.startsWith("../") || paths.isAbsolute(relative)) return file;
    return relative;
  }

  return stripLeadingDotSlash(path.posix.normalize(file));
}

export function validateHostCoreShardGroups(groups = HOST_CORE_SHARD_GROUPS) {
  if (!groups || typeof groups !== "object") {
    throw new Error("Host-core shard groups must be an object keyed by 1..4.");
  }

  const keys = Object.keys(groups);
  const expectedKeys = Array.from({ length: HOST_CORE_SHARD_COUNT }, (_, idx) => String(idx + 1));
  if (
    keys.length !== expectedKeys.length ||
    !expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(groups, key))
  ) {
    throw new Error(
      `Host-core shard groups must have exact keys ${expectedKeys.join(", ")} (got: ${keys.join(", ") || "none"}).`,
    );
  }

  const fileToShard = new Map();
  for (let shard = 1; shard <= HOST_CORE_SHARD_COUNT; shard += 1) {
    const entries = groups[shard];
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error(`Host-core shard ${shard} must be a non-empty array of test paths.`);
    }

    for (const rawEntry of entries) {
      if (typeof rawEntry !== "string" || !rawEntry.trim()) {
        throw new Error(`Host-core shard ${shard} contains a non-string or empty path entry.`);
      }
      const canonical = normalizeHostTestPath(rawEntry);
      if (rawEntry !== canonical) {
        throw new Error(
          `Host-core shard ${shard} contains non-canonical path "${rawEntry}" (expected "${canonical}").`,
        );
      }
      if (!isInHostTestScope(canonical)) {
        throw new Error(
          `Host-core shard ${shard} contains out-of-scope path "${canonical}".`,
        );
      }
      if (HOST_CORE_EXCLUDED_SET.has(canonical)) {
        throw new Error(
          `Host-core shard ${shard} must not include excluded test "${canonical}".`,
        );
      }
      const existingShard = fileToShard.get(canonical);
      if (existingShard !== undefined) {
        throw new Error(
          `Duplicate host-core test path "${canonical}" assigned to shard ${existingShard} and shard ${shard}.`,
        );
      }
      fileToShard.set(canonical, shard);
    }
  }

  const isolatedShard = fileToShard.get(HOST_CORE_ISOLATED_TEST_FILE);
  if (isolatedShard !== undefined && isolatedShard !== HOST_CORE_ISOLATED_SHARD_INDEX) {
    throw new Error(
      `Isolated test "${HOST_CORE_ISOLATED_TEST_FILE}" must belong to shard ${HOST_CORE_ISOLATED_SHARD_INDEX} (got shard ${isolatedShard}).`,
    );
  }

  return fileToShard;
}

const DEFAULT_FILE_TO_SHARD = validateHostCoreShardGroups(HOST_CORE_SHARD_GROUPS);

export function resolveHostCoreShardForFile(rawPath, options = {}) {
  const { repoRoot = "", groups = HOST_CORE_SHARD_GROUPS } = options;
  const fileToShard =
    groups === HOST_CORE_SHARD_GROUPS ? DEFAULT_FILE_TO_SHARD : validateHostCoreShardGroups(groups);
  const normalized = normalizeHostTestPath(rawPath, repoRoot);

  if (!isInHostTestScope(normalized)) {
    throw new Error(
      `Out-of-scope test path "${rawPath}" (normalized: "${normalized}") encountered while ${HOST_CORE_SHARD_ENV_VAR}=1 is active.`,
    );
  }
  if (HOST_CORE_EXCLUDED_SET.has(normalized)) {
    throw new Error(
      `Excluded host test "${normalized}" must not run inside host-core shard groups.`,
    );
  }

  const assigned = fileToShard.get(normalized);
  if (assigned !== undefined) {
    return { path: normalized, shard: assigned, uncalibrated: false };
  }
  return {
    path: normalized,
    shard: HOST_CORE_FALLBACK_SHARD_INDEX,
    uncalibrated: true,
  };
}

export function partitionHostCoreSpecs(specs, options) {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new Error("Host-core shard partitioning received an empty test spec list.");
  }

  const {
    shardIndex,
    shardCount,
    repoRoot = "",
    getPath = (spec) => (typeof spec === "string" ? spec : spec?.moduleId),
    groups = HOST_CORE_SHARD_GROUPS,
    excludeIsolatedFile = true,
    warn = (message) => console.warn(message),
  } = options ?? {};

  const { index } = assertValidShardSpec({ index: shardIndex, count: shardCount });
  const fileToShard =
    groups === HOST_CORE_SHARD_GROUPS ? DEFAULT_FILE_TO_SHARD : validateHostCoreShardGroups(groups);

  const buckets = new Map();
  for (let shard = 1; shard <= HOST_CORE_SHARD_COUNT; shard += 1) {
    buckets.set(shard, []);
  }

  const seenPaths = new Set();
  const uncalibrated = [];

  for (const spec of specs) {
    const rawPath = getPath(spec);
    const resolved = resolveHostCoreShardForFile(rawPath, { repoRoot, groups });
    if (excludeIsolatedFile && resolved.path === HOST_CORE_ISOLATED_TEST_FILE) {
      throw new Error(`The main step must --exclude ${HOST_CORE_ISOLATED_TEST_FILE} to avoid running it twice.`);
    }
    if (seenPaths.has(resolved.path)) {
      throw new Error(`Duplicate collected host-core test spec "${resolved.path}".`);
    }
    seenPaths.add(resolved.path);
    if (resolved.uncalibrated) {
      uncalibrated.push(resolved.path);
    }
    buckets.get(resolved.shard).push(spec);
  }

  const missingMapped = [];
  for (const mappedPath of fileToShard.keys()) {
    if (excludeIsolatedFile && mappedPath === HOST_CORE_ISOLATED_TEST_FILE) {
      continue;
    }
    if (!seenPaths.has(mappedPath)) {
      missingMapped.push(mappedPath);
    }
  }
  if (missingMapped.length > 0) {
    throw new Error(
      `Host-core shard collection is missing ${missingMapped.length} mapped test file(s): ${missingMapped.join(", ")}. Update .github/scripts/host-ci-groups.mjs if files were renamed/removed, or check CLI filters.`,
    );
  }

  let totalAssigned = 0;
  for (let shard = 1; shard <= HOST_CORE_SHARD_COUNT; shard += 1) {
    const bucket = buckets.get(shard);
    if (!bucket || bucket.length === 0) {
      throw new Error(
        `Host-core shard ${shard}/${HOST_CORE_SHARD_COUNT} resolved to 0 test files; empty shards are forbidden.`,
      );
    }
    totalAssigned += bucket.length;
  }

  if (totalAssigned !== specs.length) {
    throw new Error(
      `Host-core shard partition mismatch: assigned ${totalAssigned} specs out of ${specs.length}.`,
    );
  }

  if (uncalibrated.length > 0) {
    const sortedUncalibrated = [...uncalibrated].sort();
    warn(
      `[host-ci-groups] Routed ${sortedUncalibrated.length} uncalibrated host-core test file(s) to shard ${HOST_CORE_FALLBACK_SHARD_INDEX}/${HOST_CORE_SHARD_COUNT} (calibrate in .github/scripts/host-ci-groups.mjs): ${sortedUncalibrated.join(", ")}`,
    );
    return {
      selected: buckets.get(index),
      buckets,
      uncalibrated: sortedUncalibrated,
      total: specs.length,
    };
  }

  return {
    selected: buckets.get(index),
    buckets,
    uncalibrated: [],
    total: specs.length,
  };
}
