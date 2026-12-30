import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  HOST_CORE_ISOLATED_SHARD_INDEX,
  HOST_CORE_SHARD_COUNT,
} from "./host-ci-groups.mjs";

export const PLATFORM_LINUX_X64 = Object.freeze({
  label: "Linux x64",
  os: "ubuntu-latest",
  platform: "linux",
});

export const PLATFORM_WINDOWS_X64 = Object.freeze({
  label: "Windows x64",
  os: "windows-latest",
  platform: "windows",
});

export const PLATFORM_MACOS_ARM64 = Object.freeze({
  label: "macOS arm64",
  os: "macos-latest",
  platform: "macos",
});

export const PLATFORM_WINDOWS_ARM64 = Object.freeze({
  label: "Windows arm64",
  os: "windows-11-arm",
  platform: "windows",
});

export const PLATFORM_SHARDS = Object.freeze([
  { shard: "host-core", script: "test:ci:host-core" },
  { shard: "playtest-core", script: "test:ci:playtest-core" },
  { shard: "workbench-cli", script: "test:ci:workbench-cli" },
]);

export const CORE_MAC_BROWSER_SHARDS = Object.freeze([
  { shard: "host-templates", script: "test:ci:host-templates" },
  { shard: "host-e2e", script: "test:ci:host-e2e" },
  { shard: "mobile-shell", script: "test:ci:mobile-shell" },
]);

export const HEAVY_EVAL_SHARDS = Object.freeze([
  { shard: "playtest-pilots", script: "test:ci:playtest-pilots" },
  { shard: "heavy-evals", script: "test:ci:heavy-evals" },
]);

export const PR_CORE_SHARD_DEFS = Object.freeze([
  ...PLATFORM_SHARDS,
  ...CORE_MAC_BROWSER_SHARDS,
]);

export const ALL_SHARD_DEFS = Object.freeze([
  ...PR_CORE_SHARD_DEFS,
  ...HEAVY_EVAL_SHARDS,
]);

const PLAYTEST_MOBILE_SHELL_TEST_FILE = "packages/playtest/src/cloud-mobile-play-shell.test.ts";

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

const HEAVY_EVAL_TEST_FILES = new Set([
  "evals/src/m2-soak.test.ts",
  "evals/src/stage1-eval.test.ts",
]);

const ROOT_FULL_CI_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  "tsconfig.json",
  "vitest.config.ts",
]);

const DOCS_ONLY_ROOT_FILES = new Set([
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  "LICENSE",
  "NOTICE",
  "CHANGELOG",
  "AUTHORS",
  "CODEOWNERS",
]);

const TIER_RANK = Object.freeze({
  "docs-only": 1,
  "light-unit": 2,
  targeted: 3,
  full: 4,
});

export function normalizeChangedPath(rawPath) {
  return String(rawPath ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function isSkillOrAgentGuideMarkdown(file) {
  if (file === "packages/game-sdk/AGENT_GUIDE.md") return true;
  if (/^packages\/(?:engines\/)?[^/]+\/skills\//.test(file)) return true;
  return false;
}

function isTestFilePath(file) {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file);
}

export function isDesktopPackagingTriggerPath(rawPath) {
  const file = normalizeChangedPath(rawPath);
  if (!file) return false;
  if (file.startsWith("apps/desktop/") && !isTestFilePath(file)) return true;
  if (file.startsWith("packages/core/scripts/")) return true;
  if (file.startsWith("packages/engines/godot-4/scripts/") || file.startsWith("packages/engines/godot-4/native/")) {
    return true;
  }
  if (file === "pnpm-lock.yaml") return true;
  // .github/workflows/ci.yml defines PR parallel packaging, NSIS smoke, and the strict summary gate.
  if (file === ".github/workflows/ci.yml") return true;
  if (/(?:^|\/)electron-builder[^/]*$/i.test(file)) return true;
  return false;
}

function isFullCiTriggerPath(file) {
  if (ROOT_FULL_CI_FILES.has(file)) return true;
  if (
    file.startsWith(".github/") ||
    file.startsWith("apps/pressmake-cloud/") ||
    file.startsWith("packages/studio-host/") ||
    file.startsWith("apps/desktop/") ||
    file.startsWith("packages/core/") ||
    file.startsWith("packages/protocol/") ||
    file.startsWith("packages/three-runtime/") ||
    file.startsWith("packages/game-sdk/") ||
    file.startsWith("packages/engines/godot-4/scripts/") ||
    file.startsWith("packages/engines/godot-4/native/")
  ) {
    return true;
  }
  return false;
}

function isDocsOnlyPath(file) {
  if (DOCS_ONLY_ROOT_FILES.has(file)) return true;
  if (file.startsWith("docs/") || file.startsWith("brand/")) return true;
  if (/\.(md|mdx)$/i.test(file) && !isSkillOrAgentGuideMarkdown(file)) return true;
  return false;
}

function isLightUnitPath(file) {
  if (file.startsWith("apps/workbench/src/media/")) return true;
  // Marketing pages and static media have no desktop runtime. Keep unit
  // checks for shared assets such as the favicon imported by the web build.
  if (/^website\/(?:index\.html|developers\.html|app\.js|config\.js|styles\.css)$/.test(file)) return true;
  if (/^website\/assets\/(?:brand|icons|images|hero)\/.+\.(?:webp|png|svg|jpe?g|ico|avif)$/i.test(file)) return true;
  if (file.startsWith("apps/workbench/src/i18n")) return true;
  if (/\.css$/i.test(file)) return true;
  return false;
}

export function classifyChangedFile(rawPath) {
  const file = normalizeChangedPath(rawPath);
  if (!file) {
    return {
      tier: "full",
      shards: PR_CORE_SHARD_DEFS.map((s) => s.shard),
      triggersPackageSmoke: false,
      reason: "empty path",
    };
  }

  if (isFullCiTriggerPath(file)) {
    return {
      tier: "full",
      shards: PR_CORE_SHARD_DEFS.map((s) => s.shard),
      triggersPackageSmoke: isDesktopPackagingTriggerPath(file),
      reason: `core/packaging/ci path (${file})`,
    };
  }

  const templateMatch = /^packages\/engines\/(?:three-3d|phaser-2d|godot-4)\/templates\/([^/]+)\//.exec(file);
  if (templateMatch) {
    const templateName = templateMatch[1];
    const shards = ["host-templates", "mobile-shell"];
    if (templateName === "reedlight-post") {
      shards.push("host-e2e");
    }
    return { tier: "targeted", shards, triggersPackageSmoke: false, reason: `engine template ${templateName} (${file})` };
  }

  if (
    /^apps\/workbench\/src\/(?:rail-templates-craft\/covers|media)\/tpl-[\w-]+\.webp$/.test(file) ||
    /^website\/assets\/covers\/[\w-]+\.webp$/.test(file) ||
    file === "packages/cloud-contract/src/official-cover-hashes.ts"
  ) {
    return {
      tier: "targeted", shards: ["host-templates", "mobile-shell"], triggersPackageSmoke: false,
      reason: `template cover (${file})`,
    };
  }

  if (isDocsOnlyPath(file)) {
    return { tier: "docs-only", shards: [], triggersPackageSmoke: false, reason: `docs/brand metadata (${file})` };
  }

  if (isLightUnitPath(file)) {
    return { tier: "light-unit", shards: [], triggersPackageSmoke: false, reason: `static media/copy/css (${file})` };
  }

  if (file.startsWith("apps/workbench/")) {
    return { tier: "targeted", shards: ["workbench-cli"], triggersPackageSmoke: false, reason: `workbench (${file})` };
  }

  if (file === "packages/engines/wave3-template-projections.test.ts") {
    return { tier: "targeted", shards: ["workbench-cli"], triggersPackageSmoke: false, reason: `template projection test (${file})` };
  }

  if (
    file === "packages/engines/m9-preview-bridge.test.ts" ||
    /^packages\/engines\/[^/]+\/skills\//.test(file)
  ) {
    return { tier: "targeted", shards: [], triggersPackageSmoke: false, reason: `engine unit/skill check (${file})` };
  }

  if (file.startsWith("packages/engines/")) {
    return {
      tier: "targeted",
      shards: ["host-core", "host-templates", "playtest-core"],
      triggersPackageSmoke: false,
      reason: `engine adapter/core (${file})`,
    };
  }

  if (file.startsWith("packages/playtest/")) {
    if (file.startsWith("packages/playtest/src/workbench-")) {
      return { tier: "targeted", shards: ["workbench-cli"], triggersPackageSmoke: false, reason: `playtest workbench spec (${file})` };
    }
    if (file === PLAYTEST_MOBILE_SHELL_TEST_FILE) {
      return { tier: "targeted", shards: ["mobile-shell"], triggersPackageSmoke: false, reason: `playtest mobile shell spec (${file})` };
    }
    if (PLAYTEST_PILOT_TEST_FILES.has(file)) {
      return { tier: "targeted", shards: [], triggersPackageSmoke: false, reason: `heavy playtest pilot spec (deferred to release/nightly: ${file})` };
    }
    return { tier: "targeted", shards: ["playtest-core"], triggersPackageSmoke: false, reason: `playtest core (${file})` };
  }

  if (file.startsWith("packages/cloud-contract/")) {
    return { tier: "targeted", shards: [], triggersPackageSmoke: false, reason: `cloud/contract unit (${file})` };
  }

  if (HEAVY_EVAL_TEST_FILES.has(file)) {
    return { tier: "targeted", shards: [], triggersPackageSmoke: false, reason: `heavy eval spec (deferred to release/nightly: ${file})` };
  }

  if (file.startsWith("packages/agent/") || file.startsWith("cli/") || file.startsWith("evals/")) {
    return { tier: "targeted", shards: ["workbench-cli"], triggersPackageSmoke: false, reason: `agent/cli/evals (${file})` };
  }

  if (file.startsWith("scripts/")) {
    return { tier: "targeted", shards: [], triggersPackageSmoke: false, reason: `repo script (${file})` };
  }

  return {
    tier: "full",
    shards: PR_CORE_SHARD_DEFS.map((s) => s.shard),
    triggersPackageSmoke: false,
    reason: `unclassified path fallback (${file})`,
  };
}

/**
 * @typedef {{ label: string, os: string, platform: string, shard: string, script: string }} BrowserShard
 * @param {BrowserShard[]} browserShards
 * @returns {Array<BrowserShard & {
 *   hostPart: number | null, hostParts: number | null, displayName: string, runIsolatedStudioHost: boolean
 * }>}
 */
export function expandPhysicalBrowserShards(browserShards) {
  return browserShards.flatMap((entry) => {
    if (entry.label === PLATFORM_WINDOWS_X64.label && entry.shard === "host-core") {
      return Array.from({ length: HOST_CORE_SHARD_COUNT }, (_, idx) => {
        const hostPart = idx + 1;
        return {
          ...entry,
          hostPart,
          hostParts: HOST_CORE_SHARD_COUNT,
          displayName: `${entry.label} · ${entry.shard} (${hostPart}/${HOST_CORE_SHARD_COUNT})`,
          runIsolatedStudioHost: hostPart === HOST_CORE_ISOLATED_SHARD_INDEX,
        };
      });
    }
    return [
      {
        ...entry,
        hostPart: null,
        hostParts: null,
        displayName: `${entry.label} · ${entry.shard}`,
        runIsolatedStudioHost: entry.shard === "host-core",
      },
    ];
  });
}

function buildFullMatrix({
  incMac,
  incWinArm64,
  macShardPlatform,
  evalShardPlatform,
  includeHeavyEvals,
  runPackageAndSmoke,
  reason,
  changedFiles,
}) {
  const platforms = [];
  if (incMac) platforms.push({ ...PLATFORM_MACOS_ARM64 });
  platforms.push({ ...PLATFORM_WINDOWS_X64 });
  if (incWinArm64) platforms.push({ ...PLATFORM_WINDOWS_ARM64 });

  const browserShards = expandPhysicalBrowserShards([
    ...platforms.flatMap((p) => PLATFORM_SHARDS.map((s) => ({ ...p, ...s }))),
    ...CORE_MAC_BROWSER_SHARDS.map((s) => ({
      ...macShardPlatform,
      ...s,
    })),
    ...(includeHeavyEvals
      ? [
          { ...macShardPlatform, ...HEAVY_EVAL_SHARDS[0] },
          { ...evalShardPlatform, ...HEAVY_EVAL_SHARDS[1] },
        ]
      : []),
  ]);

  return {
    tier: "full",
    reason,
    changedFilesCount: changedFiles ? changedFiles.length : null,
    changedFiles,
    run_unit_and_typecheck: true,
    run_browser_gates: true,
    run_package_and_smoke: runPackageAndSmoke,
    platforms,
    unit_shards: platforms,
    browser_shards: browserShards,
  };
}

/**
 * @param {{ eventName?: string, ref?: string, inputs?: Record<string, boolean>, changedFiles?: string[] | null }} [options]
 */
export function planCiMatrix({
  eventName = "",
  ref = "",
  inputs = {},
  changedFiles = null,
} = {}) {
  const isPullRequest = eventName === "pull_request";
  const isDispatch = eventName === "workflow_dispatch";
  const isSchedule = eventName === "schedule";
  const fullCiInput = Boolean(inputs.full_ci);
  const runAllInput = Boolean(inputs.run_all_platforms);
  const incMacInput = Boolean(inputs.include_macos);
  const incWinArm64Input = Boolean(inputs.include_win_arm64);

  const isReleaseTag =
    ref.startsWith("refs/tags/v") ||
    ref.startsWith("refs/tags/mac") ||
    ref.startsWith("refs/tags/win-arm64");

  const incMac =
    ref.startsWith("refs/tags/v") ||
    ref.startsWith("refs/tags/mac") ||
    (isDispatch && (runAllInput || incMacInput));

  const incWinArm64 =
    ref.startsWith("refs/tags/v") ||
    ref.startsWith("refs/tags/win-arm64") ||
    (isDispatch && (runAllInput || incWinArm64Input));

  const unitPlatform = isPullRequest ? PLATFORM_WINDOWS_X64 : PLATFORM_LINUX_X64;
  const macShardPlatform = isPullRequest || incMac ? PLATFORM_MACOS_ARM64 : PLATFORM_LINUX_X64;
  const evalShardPlatform = PLATFORM_LINUX_X64;
  const fullMatrixPlatforms = { incMac, incWinArm64, macShardPlatform, evalShardPlatform };

  const normalizedFiles = Array.isArray(changedFiles)
    ? Array.from(new Set(changedFiles.map(normalizeChangedPath).filter(Boolean)))
    : null;

  if (isReleaseTag) {
    return buildFullMatrix({
      ...fullMatrixPlatforms,
      includeHeavyEvals: true,
      runPackageAndSmoke: true,
      reason: `release tag (${ref})`,
      changedFiles: normalizedFiles,
    });
  }

  if (isSchedule) {
    return buildFullMatrix({
      ...fullMatrixPlatforms,
      includeHeavyEvals: true,
      runPackageAndSmoke: true,
      reason: "scheduled nightly full verification",
      changedFiles: normalizedFiles,
    });
  }

  if (isDispatch && (fullCiInput || runAllInput || incMacInput || incWinArm64Input)) {
    const flags = [
      fullCiInput && "full_ci",
      runAllInput && "run_all_platforms",
      incMacInput && "include_macos",
      incWinArm64Input && "include_win_arm64",
    ].filter(Boolean);
    return buildFullMatrix({
      ...fullMatrixPlatforms,
      includeHeavyEvals: true,
      runPackageAndSmoke: true,
      reason: `workflow_dispatch (${flags.join(", ")})`,
      changedFiles: normalizedFiles,
    });
  }

  if (!normalizedFiles || normalizedFiles.length === 0) {
    return buildFullMatrix({
      ...fullMatrixPlatforms,
      includeHeavyEvals: !isPullRequest,
      runPackageAndSmoke: true,
      reason: normalizedFiles === null
        ? "changed files unavailable (safe fallback to full CI)"
        : "empty changed file list (safe fallback to full CI)",
      changedFiles: normalizedFiles,
    });
  }

  let highestTier = "docs-only";
  const shardSet = new Set();
  const fullReasons = [];
  const tierReasons = [];
  let triggersPackageSmoke = false;

  for (const file of normalizedFiles) {
    const result = classifyChangedFile(file);
    if (TIER_RANK[result.tier] > TIER_RANK[highestTier]) {
      highestTier = result.tier;
    }
    if (result.triggersPackageSmoke) {
      triggersPackageSmoke = true;
    }
    for (const shard of result.shards) {
      shardSet.add(shard);
    }
    if (result.tier === "full") {
      fullReasons.push(result.reason);
    } else if (tierReasons.length < 4) {
      tierReasons.push(result.reason);
    }
  }

  if (highestTier === "full") {
    return buildFullMatrix({
      ...fullMatrixPlatforms,
      includeHeavyEvals: false,
      runPackageAndSmoke: triggersPackageSmoke,
      reason: fullReasons.slice(0, 3).join("; "),
      changedFiles: normalizedFiles,
    });
  }

  if (highestTier === "docs-only") {
    return {
      tier: "docs-only",
      reason: `Tier 1 docs/brand only (${normalizedFiles.length} file${normalizedFiles.length === 1 ? "" : "s"})`,
      changedFilesCount: normalizedFiles.length,
      changedFiles: normalizedFiles,
      run_unit_and_typecheck: false,
      run_browser_gates: false,
      run_package_and_smoke: false,
      platforms: [],
      unit_shards: [],
      browser_shards: [],
    };
  }

  const fastPlatforms = [{ ...unitPlatform }];
  // Split only the physical unit jobs. Build sharing and packaging still
  // count one logical unit consumer per platform.
  const unitShards = eventName === "push" && unitPlatform === PLATFORM_LINUX_X64
    ? ["1/2", "2/2"].map((shard) => ({
        ...unitPlatform,
        shard,
        displayName: `${unitPlatform.label} · ${shard}`,
      }))
    : fastPlatforms;

  if (highestTier === "light-unit") {
    return {
      tier: "light-unit",
      reason: `Tier 2 static media/copy/css only (${normalizedFiles.length} file${normalizedFiles.length === 1 ? "" : "s"})`,
      changedFilesCount: normalizedFiles.length,
      changedFiles: normalizedFiles,
      run_unit_and_typecheck: true,
      run_browser_gates: false,
      run_package_and_smoke: false,
      platforms: fastPlatforms,
      unit_shards: unitShards,
      browser_shards: [],
    };
  }

  // Tier 3: targeted
  const orderedLogicalShards = PR_CORE_SHARD_DEFS
    .filter((def) => shardSet.has(def.shard))
    .map((def) => ({
      ...(CORE_MAC_BROWSER_SHARDS.includes(def) ? macShardPlatform : unitPlatform),
      ...def,
    }));

  const shardListLabel = orderedLogicalShards.length > 0
    ? orderedLogicalShards.map((s) => s.shard).join(", ")
    : "none (unit/typecheck only)";

  const orderedShards = expandPhysicalBrowserShards(orderedLogicalShards);

  return {
    tier: "targeted",
    reason: `Tier 3 targeted (${normalizedFiles.length} file${normalizedFiles.length === 1 ? "" : "s"}; shards: ${shardListLabel})`,
    changedFilesCount: normalizedFiles.length,
    changedFiles: normalizedFiles,
    run_unit_and_typecheck: true,
    run_browser_gates: orderedShards.length > 0,
    run_package_and_smoke: false,
    platforms: fastPlatforms,
    unit_shards: unitShards,
    browser_shards: orderedShards,
  };
}

// Keep native helpers on the exact same runner image and architecture. A single
// consumer compiles locally to avoid an extra install and artifact transfer.
export function sharedBuildPlatforms(plan) {
  const consumers = [
    ...(plan.run_unit_and_typecheck ? plan.platforms : []),
    ...(plan.run_browser_gates ? plan.browser_shards : []),
    ...(plan.run_package_and_smoke ? plan.platforms : []),
  ];
  const shared = new Map();
  const seen = new Set();
  for (const { os, platform, label } of consumers) {
    if (seen.has(label)) shared.set(label, { os, platform, label });
    seen.add(label);
  }
  return [...shared.values()];
}

function runGit(args, cwd) {
  return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commitExists(sha, cwd) {
  if (!sha || /^0+$/.test(sha)) return false;
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function detectChangedFilesFromGit({
  eventName = "",
  baseSha = "",
  headSha = "",
  beforeSha = "",
  afterSha = "",
  ref = "",
  cwd = process.cwd(),
} = {}) {
  try {
    if (eventName === "pull_request") {
      if (!baseSha || !headSha) return null;
      if (!commitExists(baseSha, cwd) || !commitExists(headSha, cwd)) {
        try {
          runGit(["fetch", "--no-tags", "origin", baseSha, headSha], cwd);
        } catch {
          return null;
        }
      }
      if (!commitExists(baseSha, cwd) || !commitExists(headSha, cwd)) return null;
      const out = runGit(["diff", "--no-renames", "--name-only", `${baseSha}...${headSha}`], cwd);
      return out ? out.split(/\r?\n/).filter(Boolean) : [];
    }

    if (eventName === "push") {
      if (ref.startsWith("refs/tags/")) return null;
      if (!beforeSha || /^0+$/.test(beforeSha) || !afterSha) return null;
      if (!commitExists(beforeSha, cwd) || !commitExists(afterSha, cwd)) return null;
      const out = runGit(["diff", "--no-renames", "--name-only", `${beforeSha}..${afterSha}`], cwd);
      return out ? out.split(/\r?\n/).filter(Boolean) : [];
    }

    if (eventName === "workflow_dispatch") {
      if (ref === "refs/heads/main") {
        if (!commitExists("HEAD^", cwd)) return null;
        const out = runGit(["diff", "--no-renames", "--name-only", "HEAD^..HEAD"], cwd);
        return out ? out.split(/\r?\n/).filter(Boolean) : [];
      }
      if (!commitExists("origin/main", cwd)) {
        try {
          runGit(["fetch", "--no-tags", "origin", "main"], cwd);
        } catch {
          return null;
        }
      }
      if (!commitExists("origin/main", cwd)) return null;
      const out = runGit(["diff", "--no-renames", "--name-only", "origin/main...HEAD"], cwd);
      return out ? out.split(/\r?\n/).filter(Boolean) : [];
    }

    return null;
  } catch {
    return null;
  }
}

export function formatStepSummaryMarkdown(plan) {
  const lines = [
    "### CI Smart Pruning Plan",
    "",
    `- **Tier**: \`${plan.tier}\``,
    `- **Reason**: ${plan.reason}`,
    `- **Changed files**: ${plan.changedFilesCount === null ? "unavailable (fallback)" : plan.changedFilesCount}`,
    `- **Build, Typecheck & Unit**: ${plan.run_unit_and_typecheck ? plan.unit_shards.map((p) => p.displayName || p.label).join(", ") : "skipped"}`,
    `- **Shared builds** — ${sharedBuildPlatforms(plan).map(p => p.label).join(", ") || "none"}`,
    `- **Browser Gates**: ${plan.run_browser_gates ? plan.browser_shards.map((s) => s.displayName || `${s.label} · ${s.shard}`).join(", ") : "skipped"}`,
    `- **Desktop Package & Smoke**: ${plan.run_package_and_smoke ? plan.platforms.map((p) => p.label).join(", ") : "skipped"}`,
  ];
  if (Array.isArray(plan.changedFiles) && plan.changedFiles.length > 0) {
    lines.push("", "<details><summary>Changed files</summary>", "");
    for (const f of plan.changedFiles.slice(0, 100)) {
      lines.push(`- \`${f}\``);
    }
    if (plan.changedFiles.length > 100) {
      lines.push(`- ...and ${plan.changedFiles.length - 100} more`);
    }
    lines.push("", "</details>");
  }
  return `${lines.join("\n")}\n`;
}

function parseBoolEnv(val) {
  return String(val ?? "").toLowerCase() === "true";
}

function main() {
  const args = process.argv.slice(2);
  let filesArg = null;
  let printJson = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--files" && args[i + 1]) {
      filesArg = args[i + 1].split(",").map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (args[i] === "--json") {
      printJson = true;
    }
  }

  const eventName = process.env.EVENT_NAME || "";
  const ref = process.env.GITHUB_REF_STR || "";
  const inputs = {
    full_ci: parseBoolEnv(process.env.FULL_CI),
    run_all_platforms: parseBoolEnv(process.env.RUN_ALL),
    include_macos: parseBoolEnv(process.env.INC_MAC),
    include_win_arm64: parseBoolEnv(process.env.INC_WIN_ARM64),
  };

  let changedFiles = filesArg;
  if (changedFiles === null && process.env.CHANGED_FILES_JSON) {
    try {
      const parsed = JSON.parse(process.env.CHANGED_FILES_JSON);
      changedFiles = Array.isArray(parsed) ? parsed : null;
    } catch {
      changedFiles = null;
    }
  }
  if (changedFiles === null && eventName) {
    changedFiles = detectChangedFilesFromGit({
      eventName,
      baseSha: process.env.BASE_SHA || "",
      headSha: process.env.HEAD_SHA || "",
      beforeSha: process.env.BEFORE_SHA || "",
      afterSha: process.env.AFTER_SHA || "",
      ref,
      cwd: process.cwd(),
    });
  }

  const plan = planCiMatrix({ eventName, ref, inputs, changedFiles });
  const builds = sharedBuildPlatforms(plan);

  if (process.env.GITHUB_OUTPUT) {
    const safeReason = String(plan.reason).replace(/[\r\n]+/g, " ");
    const out = [
      `tier=${plan.tier}`,
      `reason=${safeReason}`,
      `run_unit_and_typecheck=${String(plan.run_unit_and_typecheck)}`,
      `run_browser_gates=${String(plan.run_browser_gates)}`,
      `run_package_and_smoke=${String(plan.run_package_and_smoke)}`,
      `shared_builds=${JSON.stringify(builds)}`,
      `shared_labels=${JSON.stringify(builds.map(p => p.label))}`,
      `platforms=${JSON.stringify(plan.platforms)}`,
      `unit_shards=${JSON.stringify(plan.unit_shards)}`,
      `browser_shards=${JSON.stringify(plan.browser_shards)}`,
      "",
    ].join("\n");
    appendFileSync(process.env.GITHUB_OUTPUT, out);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatStepSummaryMarkdown(plan));
  }

  if (printJson || !process.env.GITHUB_OUTPUT) {
    process.stdout.write(`${JSON.stringify({ ...plan, shared_builds: builds }, null, 2)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
