import { normalizeHostTestPath as normalizeRepoPath } from "./host-ci-groups.mjs";

export const PLAYTEST_CORE_SHARD_ENV_VAR = "PRESSMAKE_PLAYTEST_CORE_SHARD_GROUPS";
export const PLAYTEST_CORE_SHARD_COUNT = 4;
const FALLBACK_PART = 4;

export const PLAYTEST_MOBILE_SHELL_TEST_FILE = "packages/playtest/src/cloud-mobile-play-shell.test.ts";

const PLAYTEST_PILOT_TEST_FILES = new Set([
  "packages/playtest/src/original-3d-pilots.test.ts",
  "packages/playtest/src/local-rule-puzzle-playable.test.ts",
  "packages/playtest/src/starter-art-recipe-playable.test.ts",
  "packages/playtest/src/harbor-post-playable.test.ts",
  "packages/playtest/src/original-stage-second-sentence.test.ts",
  "packages/playtest/src/f1-gates.browser.test.ts",
  "packages/playtest/src/creator-chat-boundary.browser.test.ts",
  "packages/playtest/src/f1-actor.browser.test.ts",
  "packages/playtest/src/f1-audio.browser.test.ts",
  "packages/playtest/src/f1-first-playable.browser.test.ts",
  "packages/playtest/src/creator-chat-display.browser.test.ts",
]);

export function isPlaytestPilotTest(file) {
  return PLAYTEST_PILOT_TEST_FILES.has(file);
}

function files(stems) {
  return Object.freeze(stems.map((stem) => `packages/playtest/src/${stem}.test.ts`));
}

// Balance by hosted file timings, keeping the two expensive Citrus suites apart.
// New core tests run in part 4 until the next timing calibration.
export const PLAYTEST_CORE_SHARD_GROUPS = Object.freeze({
  1: files([
    "citrus-faults.browser",
    "audio-lifecycle",
    "boot-readiness",
    "concurrent-review",
    "core-assertions",
    "experience-replay",
    "first-control-metering",
    "fixed-step-recorder",
    "frame-cadence",
    "gpu-capability-probe",
    "live-preview-mute",
    "motion-diagnostics",
    "part-study",
    "quality-gate",
  ]),
  2: files([
    "citrus-progressive.browser",
    "voxa-play/pixel-lifecycle.browser",
    "action-evidence",
    "experience-replay.browser",
    "card-paint",
    "scene-audit",
  ]),
  3: files([
    "round-check.browser",
    "experience-review",
    "vfx-preset-health",
    "fast-track",
    "edit-continuity.browser",
    "quality-gate.browser",
    "action-idle-timing",
    "delivery-health-gate",
    "simulate-strategies",
    "ui-craft-capture",
  ]),
  4: files([
    "playtest",
    "runner",
    "blank-three-input.browser",
    "blank-phaser-input.browser",
    "voxa-play/input.browser",
    "basalt-desktop-start.browser",
    "clip-composer-media",
    "play-session",
    "replay-parity",
    "representative-audio",
    "review-findings",
    "review-media",
    "scene-audit.webgpu",
    "server-brotli",
    "ui-craft-audit",
    "ui-layout-audit",
    "vfx-preview",
    "visual-review-evidence",
    "voxa-play/policy",
  ]),
});

export function isPlaytestCoreShardGroupsEnabled(env = process.env) {
  const flag = env[PLAYTEST_CORE_SHARD_ENV_VAR];
  if (flag === undefined || flag === "" || flag === "0") return false;
  if (flag === "1") return true;
  throw new Error(`Invalid ${PLAYTEST_CORE_SHARD_ENV_VAR} value "${flag}". Expected 0 or 1.`);
}

export function assertPlaytestShard(shard, expected) {
  if (!shard || shard.count !== PLAYTEST_CORE_SHARD_COUNT ||
      !Number.isInteger(shard.index) || shard.index < 1 || shard.index > PLAYTEST_CORE_SHARD_COUNT) {
    throw new Error(`Invalid playtest-core shard. Expected --shard=<1..${PLAYTEST_CORE_SHARD_COUNT}>/${PLAYTEST_CORE_SHARD_COUNT}.`);
  }
  if (expected && (shard.index !== expected.index || shard.count !== expected.count)) {
    throw new Error(`Playtest-core shard mismatch: CLI requested ${expected.index}/${expected.count}, Vitest resolved ${shard.index}/${shard.count}.`);
  }
  return shard;
}

export function parsePlaytestShardCliArg(argv = process.argv) {
  const values = [];
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    const arg = argv[i];
    if (arg === "--shard") values.push(argv[++i]);
    else if (arg.startsWith("--shard=")) values.push(arg.slice("--shard=".length));
  }
  const match = values.length === 1 && /^([1-9]\d*)\/([1-9]\d*)$/.exec(values[0]);
  if (!match) {
    throw new Error(`${PLAYTEST_CORE_SHARD_ENV_VAR}=1 requires exactly one explicit --shard=i/${PLAYTEST_CORE_SHARD_COUNT} before "--".`);
  }
  return assertPlaytestShard({ index: Number(match[1]), count: Number(match[2]) });
}

function corePath(rawPath, repoRoot) {
  const file = normalizeRepoPath(rawPath, repoRoot);
  if (!file.startsWith("packages/playtest/") || !file.endsWith(".test.ts")) {
    throw new Error(`Out-of-scope playtest-core path "${rawPath}".`);
  }
  // The package script excludes these before sharding. Fail if a selector leaks.
  if (file === PLAYTEST_MOBILE_SHELL_TEST_FILE || isPlaytestPilotTest(file) || /\/workbench-[^/]*$/.test(file)) {
    throw new Error(`Excluded test "${file}" reached playtest-core.`);
  }
  return file;
}

export function partitionPlaytestCoreSpecs(specs, {
  shardIndex, shardCount, repoRoot, groups = PLAYTEST_CORE_SHARD_GROUPS, warn = console.warn,
}) {
  const { index } = assertPlaytestShard({ index: shardIndex, count: shardCount });
  const assignments = new Map();
  const buckets = new Map();
  if (Object.keys(groups).length !== PLAYTEST_CORE_SHARD_COUNT) {
    throw new Error(`Expected exactly ${PLAYTEST_CORE_SHARD_COUNT} playtest-core groups.`);
  }
  for (let part = 1; part <= PLAYTEST_CORE_SHARD_COUNT; part++) {
    const entries = groups[part];
    if (!Array.isArray(entries) || !entries.length) throw new Error(`Empty playtest-core shard ${part}.`);
    buckets.set(part, []);
    for (const file of entries) {
      if (corePath(file) !== file) throw new Error(`Non-canonical playtest-core path "${file}".`);
      if (assignments.has(file)) throw new Error(`Duplicate playtest-core assignment "${file}".`);
      assignments.set(file, part);
    }
  }

  const seen = new Set();
  const uncalibrated = [];
  for (const spec of specs) {
    const file = corePath(spec.moduleId, repoRoot);
    if (seen.has(file)) throw new Error(`Duplicate collected playtest-core test "${file}".`);
    seen.add(file);
    const part = assignments.get(file);
    if (part === undefined) uncalibrated.push(file);
    buckets.get(part ?? FALLBACK_PART).push(spec);
  }
  const missing = [...assignments.keys()].filter((file) => !seen.has(file));
  if (missing.length) {
    throw new Error(`Missing mapped playtest-core tests: ${missing.join(", ")}. Check filters or update playtest-ci-groups.mjs.`);
  }
  if (index === FALLBACK_PART && uncalibrated.length) {
    warn(`[playtest-ci-groups] Routed uncalibrated tests to shard ${index}/${shardCount}: ${uncalibrated.sort().join(", ")}`);
  }
  return { selected: buckets.get(index), buckets, uncalibrated };
}
