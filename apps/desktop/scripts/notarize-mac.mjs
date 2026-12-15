import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { verifyMacApp, verifyMacDmg } from "./verify-mac-app.mjs";

export const MAC_SKIP_NOTARIZE_ENV = "PRESSMAKE_MAC_SKIP_NOTARIZE";
export const MAC_CAFFEINATE_BIN = "/usr/bin/caffeinate";

const ELECTRON_BUILDER_ARCH_NAMES = {
  0: "ia32",
  1: "x64",
  2: "armv7l",
  3: "arm64",
  4: "universal",
};

const recordedMacArtifactsByArch = new Map();

export function resetMacBuildHookState() {
  recordedMacArtifactsByArch.clear();
}

function scrubSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (s) {
      out = out.split(s).join("[REDACTED_SECRET]");
    }
  }
  return out;
}

/**
 * Runs a subprocess via `spawn` (NEVER `execFile`, which embeds raw argv `--password` into `err.cmd` / `err.message`)
 * and scrubs all secrets from stderr/stdout before throwing a sanitized Error on non-zero exit.
 */
function runRedactedCommand(command, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const secrets = opts.secrets ?? [];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error(`[notarize] ${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-8000);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-8000);
    });

    child.once("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`[notarize] Failed to launch ${command}: ${scrubSecrets(err.message, secrets)}`));
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout: scrubSecrets(stdout, secrets), stderr: scrubSecrets(stderr, secrets) });
        return;
      }
      const tail = scrubSecrets(`${stderr}\n${stdout}`, secrets).trim().slice(-600);
      const reason = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      reject(
        new Error(
          `[notarize] ${command} failed (${reason})${tail ? `: ${tail}` : ""}`,
        ),
      );
    });
  });
}

export function isTruthyEnvFlag(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveMacNotarizationConfig(env = process.env) {
  const keychainProfile = env.APPLE_NOTARY_KEYCHAIN_PROFILE?.trim() || "";
  const keychain = env.APPLE_KEYCHAIN?.trim() || "";
  const apiKey = env.APPLE_API_KEY?.trim() || "";
  const apiKeyId = env.APPLE_API_KEY_ID?.trim() || "";
  const apiIssuer = env.APPLE_API_ISSUER?.trim() || "";
  const appleId = env.APPLE_ID?.trim() || "";
  const password = env.APPLE_APP_SPECIFIC_PASSWORD?.trim() || "";
  const teamId = env.APPLE_TEAM_ID?.trim() || "";

  let authMode = null;
  if (keychainProfile) {
    authMode = "keychain-profile";
  } else if (apiKey && apiKeyId) {
    authMode = "api-key";
  } else if (appleId && password && teamId) {
    authMode = "apple-id";
  }

  const hasCredentials = Boolean(authMode);
  const skipNotarize = isTruthyEnvFlag(env[MAC_SKIP_NOTARIZE_ENV]);
  const shouldNotarize = hasCredentials && !skipNotarize;
  return {
    authMode,
    keychainProfile,
    keychain,
    apiKey,
    apiKeyId,
    apiIssuer,
    appleId,
    password,
    teamId,
    hasCredentials,
    skipNotarize,
    shouldNotarize,
  };
}

export function collectNotarizationSecrets(config, extra = []) {
  return [
    config?.password,
    config?.appleId,
    config?.teamId,
    config?.keychainProfile,
    config?.keychain,
    config?.apiKey,
    config?.apiKeyId,
    config?.apiIssuer,
    ...extra,
  ].filter(Boolean);
}

export function buildNotarytoolSubmitArgs(artifactPath, config) {
  if (config.authMode === "keychain-profile" || (!config.authMode && config.keychainProfile)) {
    const args = ["notarytool", "submit", artifactPath, "--keychain-profile", config.keychainProfile];
    if (config.keychain) {
      args.push("--keychain", config.keychain);
    }
    args.push("--wait");
    return args;
  }
  if (config.authMode === "api-key" || (!config.authMode && config.apiKey && config.apiKeyId)) {
    const args = ["notarytool", "submit", artifactPath, "--key", config.apiKey, "--key-id", config.apiKeyId];
    if (config.apiIssuer) {
      args.push("--issuer", config.apiIssuer);
    }
    args.push("--wait");
    return args;
  }
  return [
    "notarytool",
    "submit",
    artifactPath,
    "--apple-id",
    config.appleId,
    "--password",
    config.password,
    "--team-id",
    config.teamId,
    "--wait",
  ];
}

export function wrapNotaryCommandWithCaffeinate(
  command,
  args,
  { platform = process.platform, exists = existsSync } = {},
) {
  if (platform === "darwin" && exists(MAC_CAFFEINATE_BIN)) {
    return {
      command: MAC_CAFFEINATE_BIN,
      args: ["-i", command, ...args],
    };
  }
  return { command, args };
}

function assertNotarytoolAccepted(stdout) {
  const text = String(stdout ?? "");
  const match =
    text.match(/^\s*status:\s*(\S+)/mi) ??
    text.match(/"status"\s*:\s*"([^"]+)"/i);
  if (match && match[1].toLowerCase() !== "accepted") {
    throw new Error(`[notarize] Apple notarization did not accept submission (status: ${match[1]})`);
  }
}

function isUnsignedMacBuild(packager, env = process.env) {
  return (
    !packager?.forceCodeSigning &&
    env.CSC_IDENTITY_AUTO_DISCOVERY === "false" &&
    !env.CSC_LINK &&
    !env.CSC_NAME
  );
}

export function hasMacDmgTarget(context, env = process.env) {
  if (Array.isArray(context?.targets)) {
    return context.targets.some((target) => {
      const name = typeof target === "string" ? target : target?.name;
      return name === "dmg";
    });
  }
  return isTruthyEnvFlag(env.PRESSMAKE_MAC_DEFER_NOTARIZE_TO_DMG);
}

function resolveArchKey(arch, filePath = "") {
  if (typeof arch === "number" && ELECTRON_BUILDER_ARCH_NAMES[arch]) {
    return ELECTRON_BUILDER_ARCH_NAMES[arch];
  }
  if (typeof arch === "string" && arch.trim()) {
    return arch.trim().toLowerCase();
  }
  const fileMatch = String(filePath).match(/-(arm64|x64|universal)\.(?:dmg|zip)$/i);
  if (fileMatch) return fileMatch[1].toLowerCase();
  const dirMatch = String(filePath).match(/(?:^|[\\/])mac-(arm64|x64|universal)(?:$|[\\/])/i);
  if (dirMatch) return dirMatch[1].toLowerCase();
  if (/(?:^|[\\/])mac(?:$|[\\/])/i.test(String(filePath))) return "x64";
  return "default";
}

function recordMacArtifact(archKey, patch) {
  const prev = recordedMacArtifactsByArch.get(archKey) ?? {};
  recordedMacArtifactsByArch.set(archKey, { ...prev, ...patch });
}

export async function resolveDmgSigningIdentity({
  env = process.env,
  keychainFile = "",
  expectedTeam = "",
} = {}) {
  const explicitName = env.CSC_NAME?.trim();
  if (explicitName) {
    return explicitName;
  }

  const securityArgs = ["find-identity", "-v", "-p", "codesigning"];
  if (keychainFile) {
    securityArgs.push(keychainFile);
  }
  let stdout = "";
  try {
    ({ stdout } = await runRedactedCommand("/usr/bin/security", securityArgs, {
      timeoutMs: 30_000,
      secrets: [keychainFile].filter(Boolean),
    }));
  } catch {
    throw new Error("[macOS signing] Unable to look up Developer ID Application identity for DMG signing");
  }
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*\d+\) ([0-9A-F]{40}) "Developer ID Application: .+ \(([A-Z0-9]{10})\)"\s*$/);
    if (!match) continue;
    if (!expectedTeam || match[2] === expectedTeam) {
      return match[1];
    }
  }
  throw new Error("[macOS signing] Unable to resolve Developer ID Application identity for DMG signing");
}

export async function signMacDmg(
  dmgPath,
  { identity, keychainFile = "", expectedTeam, secrets = [] } = {},
) {
  if (!identity) {
    throw new Error("[macOS signing] Missing signing identity for DMG signing");
  }
  const codesignArgs = ["--force", "--timestamp", "--sign", identity];
  if (keychainFile) {
    codesignArgs.push("--keychain", keychainFile);
  }
  codesignArgs.push(dmgPath);
  await runRedactedCommand("/usr/bin/codesign", codesignArgs, {
    timeoutMs: 180_000,
    secrets: [...secrets, identity, keychainFile, expectedTeam].filter(Boolean),
  });
  await verifyMacDmg(dmgPath, expectedTeam);
}

export async function stapleAndValidateArtifact(
  artifactPath,
  { secrets = [], retryCount = 3, retryDelayMs = 5_000 } = {},
) {
  const attempts = Math.max(1, retryCount);
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await runRedactedCommand("xcrun", ["stapler", "staple", artifactPath], {
        timeoutMs: 120_000,
        secrets,
      });
      lastError = null;
      break;
    } catch (error) {
      lastError = error;
      if (attempt < attempts && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }
  if (lastError) {
    throw lastError;
  }
  await runRedactedCommand("xcrun", ["stapler", "validate", artifactPath], {
    timeoutMs: 120_000,
    secrets,
  });
}

export async function refreshMacZipFromApp(appPath, zipPath, { secrets = [] } = {}) {
  const tmpZip = `${zipPath}.stapled-${process.pid}-${Date.now()}.tmp`;
  try {
    await runRedactedCommand("ditto", ["-c", "-k", "--keepParent", appPath, tmpZip], {
      timeoutMs: 180_000,
      secrets,
    });
    await rename(tmpZip, zipPath);
  } catch (error) {
    await rm(tmpZip, { force: true }).catch(() => {});
    throw error;
  }
}

async function runNotarytoolSubmit(artifactPath, config, { secrets, platform, exists, timeoutMs = 1_200_000 } = {}) {
  const notaryArgs = buildNotarytoolSubmitArgs(artifactPath, config);
  const { command, args } = wrapNotaryCommandWithCaffeinate("xcrun", notaryArgs, { platform, exists });
  const result = await runRedactedCommand(command, args, {
    timeoutMs,
    secrets,
  });
  assertNotarytoolAccepted(result.stdout);
  return result;
}

export async function notarizeAndStapleMacDistArtifacts({
  appPath,
  dmgPath,
  zipPath,
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  stapleRetryCount = 3,
  stapleRetryDelayMs = 5_000,
} = {}) {
  const config = resolveMacNotarizationConfig(env);
  if (config.skipNotarize) {
    console.log(`[notarize] Skipping macOS notarization (${MAC_SKIP_NOTARIZE_ENV}=1)`);
    return { notarized: false, mode: "skipped" };
  }
  if (!config.hasCredentials || !config.shouldNotarize) {
    console.log(
      "[notarize] Skipping macOS notarization (APPLE_NOTARY_KEYCHAIN_PROFILE, APPLE_API_KEY / APPLE_API_KEY_ID, or APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID not set)",
    );
    return { notarized: false, mode: "no-credentials" };
  }

  const secrets = collectNotarizationSecrets(config);

  if (dmgPath) {
    console.log(`[notarize] Submitting signed DMG ${path.basename(dmgPath)} to Apple notarytool (single submission)...`);
    await runNotarytoolSubmit(dmgPath, config, { secrets, platform, exists });

    console.log(`[notarize] Stapling & validating ticket on ${path.basename(dmgPath)}...`);
    await stapleAndValidateArtifact(dmgPath, {
      secrets,
      retryCount: stapleRetryCount,
      retryDelayMs: stapleRetryDelayMs,
    });

    if (appPath) {
      console.log(`[notarize] Stapling & validating ticket on ${path.basename(appPath)}...`);
      await stapleAndValidateArtifact(appPath, {
        secrets,
        retryCount: stapleRetryCount,
        retryDelayMs: stapleRetryDelayMs,
      });
    }

    if (zipPath && appPath) {
      console.log(`[notarize] Refreshing ${path.basename(zipPath)} from stapled ${path.basename(appPath)}...`);
      await refreshMacZipFromApp(appPath, zipPath, { secrets });
    }

    console.log("[notarize] Single-submission macOS DMG notarization & dual stapling succeeded.");
    return {
      notarized: true,
      mode: "dmg",
      stapledDmg: dmgPath,
      stapledApp: appPath || null,
      refreshedZip: zipPath && appPath ? zipPath : null,
    };
  }

  if (!appPath) {
    throw new Error("[notarize] Missing macOS .app path for notarization");
  }

  const appName = path.basename(appPath, ".app");
  const tmpZip = path.join(os.tmpdir(), `${appName}-${Date.now()}.notarize.zip`);
  try {
    console.log(`[notarize] Archiving ${appPath} for Apple notarization...`);
    await runRedactedCommand("ditto", ["-c", "-k", "--keepParent", appPath, tmpZip], {
      timeoutMs: 180_000,
      secrets,
    });
    console.log("[notarize] Submitting to Apple notarytool...");
    await runNotarytoolSubmit(tmpZip, config, { secrets, platform, exists });
    console.log(`[notarize] Stapling & validating ticket on ${appPath}...`);
    await stapleAndValidateArtifact(appPath, {
      secrets,
      retryCount: stapleRetryCount,
      retryDelayMs: stapleRetryDelayMs,
    });
  } finally {
    await rm(tmpZip, { force: true }).catch(() => {});
  }

  if (zipPath) {
    console.log(`[notarize] Refreshing ${path.basename(zipPath)} from stapled ${path.basename(appPath)}...`);
    await refreshMacZipFromApp(appPath, zipPath, { secrets });
  }

  console.log("[notarize] macOS notarization & stapling succeeded.");
  return {
    notarized: true,
    mode: "app",
    stapledDmg: null,
    stapledApp: appPath,
    refreshedZip: zipPath || null,
  };
}

function deriveMacAppPath(outDir, archKey, productName, exists = existsSync) {
  if (!outDir) return null;
  const appBundle = `${productName}.app`;
  const candidates =
    archKey === "x64"
      ? [path.join(outDir, "mac", appBundle), path.join(outDir, "mac-x64", appBundle)]
      : archKey === "default"
        ? [path.join(outDir, "mac-arm64", appBundle), path.join(outDir, "mac", appBundle)]
        : [path.join(outDir, `mac-${archKey}`, appBundle), path.join(outDir, "mac", appBundle)];
  return candidates.find((candidate) => exists(candidate)) ?? candidates[0];
}

export function resolveMacDmgArtifactSets(buildResult, { exists = existsSync } = {}) {
  const artifactPaths = Array.isArray(buildResult?.artifactPaths) ? buildResult.artifactPaths : [];
  const productName = buildResult?.configuration?.productName || "VoxaGame";
  const outDir = buildResult?.outDir || "";
  const zipByArch = new Map();
  for (const filePath of artifactPaths) {
    if (filePath.toLowerCase().endsWith(".zip")) {
      zipByArch.set(resolveArchKey(undefined, filePath), filePath);
    }
  }

  const seenDmgPaths = new Set();
  const entries = [];

  for (const [archKey, recorded] of recordedMacArtifactsByArch.entries()) {
    if (!recorded.dmgPath) continue;
    seenDmgPaths.add(recorded.dmgPath);
    const matchingZip =
      recorded.zipPath ||
      artifactPaths.find((p) => p === recorded.dmgPath.replace(/\.dmg$/i, ".zip")) ||
      zipByArch.get(archKey) ||
      null;
    entries.push({
      archKey,
      dmgPath: recorded.dmgPath,
      appPath: recorded.appPath || deriveMacAppPath(outDir, archKey, productName, exists),
      zipPath: matchingZip,
    });
  }

  for (const filePath of artifactPaths) {
    if (!filePath.toLowerCase().endsWith(".dmg") || seenDmgPaths.has(filePath)) continue;
    seenDmgPaths.add(filePath);
    const archKey = resolveArchKey(undefined, filePath);
    const recorded = recordedMacArtifactsByArch.get(archKey);
    const matchingZip =
      recorded?.zipPath ||
      artifactPaths.find((p) => p === filePath.replace(/\.dmg$/i, ".zip")) ||
      zipByArch.get(archKey) ||
      null;
    entries.push({
      archKey,
      dmgPath: filePath,
      appPath: recorded?.appPath || deriveMacAppPath(outDir, archKey, productName, exists),
      zipPath: matchingZip,
    });
  }

  return entries;
}

/**
 * Single authoritative env-gated macOS notarization hook for `electron-builder` (`afterSign`).
 * (`mac.notarize: false` is set in `electron-builder.yml` so electron-builder never runs a duplicate pass.)
 *
 * When a build includes a `.dmg` target, `afterSign` verifies `VoxaGame.app` and defers Apple
 * notarization to `afterAllArtifactBuild`, where the signed `.dmg` is submitted once, both `.dmg`
 * and `.app` are stapled & validated, and `.zip` (when present) is refreshed from the stapled `.app`.
 * When no `.dmg` target is present (e.g. `--mac dir` or `--mac zip`), `afterSign` notarizes and
 * staples `.app` directly before `.zip` packaging.
 *
 * Supported credential paths (strictly redacted on failure; never exposed in Error.cmd/Error.message):
 *   1. `APPLE_NOTARY_KEYCHAIN_PROFILE` (+ optional `APPLE_KEYCHAIN`) — preferred, zero secrets in argv
 *   2. `APPLE_API_KEY` + `APPLE_API_KEY_ID` (+ optional `APPLE_API_ISSUER`) — App Store Connect API Key
 *   3. `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` — CI fallback
 * Explicit local opt-out (keeps Developer ID deep verification & DMG signing intact while skipping Apple notarization):
 *   - `PRESSMAKE_MAC_SKIP_NOTARIZE=1`
 */
export default async function notarizeMacApp(context) {
  if (context.electronPlatformName !== "darwin") return;
  // electron-builder 26 can call afterSign even when macOS signing was skipped.
  if (isUnsignedMacBuild(context.packager, process.env)) return;

  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  await verifyMacApp(appPath, process.env.PRESSMAKE_MAC_EXPECTED_TEAM);
  console.log("[macOS signing] Verified Developer ID signature and designated requirement");

  const archKey = resolveArchKey(context.arch, context.appOutDir);
  recordMacArtifact(archKey, { appPath });

  const config = resolveMacNotarizationConfig(process.env);
  if (config.skipNotarize) {
    console.log(`[notarize] Skipping macOS notarization (${MAC_SKIP_NOTARIZE_ENV}=1)`);
    return;
  }
  if (!config.hasCredentials || !config.shouldNotarize) {
    console.log(
      "[notarize] Skipping macOS notarization (APPLE_NOTARY_KEYCHAIN_PROFILE, APPLE_API_KEY / APPLE_API_KEY_ID, or APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID not set)",
    );
    return;
  }

  if (hasMacDmgTarget(context, process.env)) {
    console.log(
      "[notarize] Deferring Apple notarization to signed .dmg (single-submission notarization + dual stapling)",
    );
    return;
  }

  await notarizeAndStapleMacDistArtifacts({ appPath, env: process.env });
}

export { notarizeMacApp as afterSign };

export async function artifactBuildCompleted(event) {
  if (event?.packager?.platform?.nodeName !== "darwin") return;
  if (isUnsignedMacBuild(event.packager, process.env)) return;

  const targetName = event?.target?.name;
  const lowerFile = String(event?.file ?? "").toLowerCase();
  const archKey = resolveArchKey(event.arch, event.file);
  if (targetName === "zip" && lowerFile.endsWith(".zip")) {
    recordMacArtifact(archKey, { zipPath: event.file });
    return;
  }
  if (targetName !== "dmg" || !lowerFile.endsWith(".dmg")) return;

  const expectedTeam = process.env.PRESSMAKE_MAC_EXPECTED_TEAM;
  if (!event.packager?.forceCodeSigning && !expectedTeam && !process.env.CSC_NAME && !process.env.CSC_LINK) {
    return;
  }

  let keychainFile = process.env.CSC_KEYCHAIN?.trim() || "";
  if (!keychainFile && event.packager?.codeSigningInfo) {
    const info = await event.packager.codeSigningInfo.value;
    if (info?.keychainFile) {
      keychainFile = info.keychainFile;
    }
  }

  const identity = await resolveDmgSigningIdentity({
    env: process.env,
    keychainFile,
    expectedTeam,
  });

  console.log(`[macOS signing] Signing ${path.basename(event.file)} with Developer ID + timestamp...`);
  await signMacDmg(event.file, { identity, keychainFile, expectedTeam });
  console.log(`[macOS signing] Verified Developer ID signature and timestamp on ${path.basename(event.file)}`);

  const appOutDir =
    typeof event.packager?.computeAppOutDir === "function" && event.target?.outDir
      ? event.packager.computeAppOutDir(event.target.outDir, event.arch)
      : null;
  const productFilename = event.packager?.appInfo?.productFilename;
  const appPath = appOutDir && productFilename ? path.join(appOutDir, `${productFilename}.app`) : null;
  recordMacArtifact(archKey, { dmgPath: event.file, ...(appPath ? { appPath } : {}) });
}

export async function afterAllArtifactBuild(buildResult) {
  try {
    if (buildResult?.platformToTargets) {
      const hasMacPlatform = Array.from(buildResult.platformToTargets.keys()).some(
        (platform) => platform?.nodeName === "darwin" || platform?.name === "mac",
      );
      if (!hasMacPlatform) return [];
    }
    if (isUnsignedMacBuild({ forceCodeSigning: buildResult?.configuration?.forceCodeSigning }, process.env)) {
      return [];
    }

    const config = resolveMacNotarizationConfig(process.env);
    if (config.skipNotarize) {
      console.log(`[notarize] Skipping macOS DMG notarization & stapling (${MAC_SKIP_NOTARIZE_ENV}=1)`);
      return [];
    }
    if (!config.hasCredentials || !config.shouldNotarize) {
      return [];
    }

    const dmgEntries = resolveMacDmgArtifactSets(buildResult);
    if (dmgEntries.length === 0) {
      return [];
    }

    for (const entry of dmgEntries) {
      await notarizeAndStapleMacDistArtifacts({
        appPath: entry.appPath,
        dmgPath: entry.dmgPath,
        zipPath: entry.zipPath,
        env: process.env,
      });
    }
    return [];
  } finally {
    resetMacBuildHookState();
  }
}
