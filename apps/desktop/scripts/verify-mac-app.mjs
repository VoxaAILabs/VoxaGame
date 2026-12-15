import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
// macOS Keychain stability invariants (DO NOT CHANGE across releases):
// - Electron `safeStorage` (Chromium OSCrypt) derives the Keychain service name from
//   `CFBundleName` -> "VoxaGame Safe Storage".
// - The Keychain ACL / codesign Designated Requirement binds access to `CFBundleIdentifier`
//   (`identifier "com.pressmake.desktop"`) and our Apple Developer Team ID.
// Changing either field silently invalidates all existing users' saved credentials.
export const EXPECTED_MAC_BUNDLE_IDENTIFIER = "com.pressmake.desktop";
export const EXPECTED_MAC_BUNDLE_NAME = "VoxaGame";
const appId = EXPECTED_MAC_BUNDLE_IDENTIFIER;
const expectedBundleName = EXPECTED_MAC_BUNDLE_NAME;
const developerIdIntermediate = "1.2.840.113635.100.6.2.6";
const developerIdApplication = "1.2.840.113635.100.6.1.13";
const teamIdPattern = /^[A-Z0-9]{10}$/;

function configuredSigningTeam(env) {
  const team = env.PRESSMAKE_MAC_EXPECTED_TEAM?.trim();
  if (team && !teamIdPattern.test(team)) throw new Error("Invalid VoxaGame Apple Developer Team ID");
  return team;
}

export async function readLocalSigningIdentity() {
  const pin = path.join(os.homedir(), ".config", "pressmake-signing", "certificate-sha1");
  const fingerprint = await readFile(pin, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (!fingerprint) return null;
  const certificate = fingerprint.trim().toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(certificate)) {
    throw new Error("Invalid VoxaGame Developer ID certificate fingerprint");
  }
  const { stdout } = await run("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]).catch(() => {
    throw new Error("Unable to look up the VoxaGame Developer ID Application identity");
  });
  for (const line of stdout.split("\n")) {
    const match = line.match(/^\s*\d+\) ([0-9A-F]{40}) "Developer ID Application: .+ \(([A-Z0-9]{10})\)"\s*$/);
    if (match?.[1] === certificate) return { certificate, team: match[2] };
  }
  throw new Error("The configured VoxaGame Developer ID Application identity is unavailable");
}

export async function resolveMacSigning(env) {
  const name = env.CSC_NAME?.trim();
  const explicitIdentity = Boolean(env.CSC_LINK?.trim() || name);
  if (!explicitIdentity && env.CSC_IDENTITY_AUTO_DISCOVERY === "false") return null;
  if (name === "-") throw new Error("VoxaGame macOS installation builds require Developer ID Application signing");

  const configuredTeam = configuredSigningTeam(env);
  const identity = !explicitIdentity || !configuredTeam ? await readLocalSigningIdentity() : null;
  if (!explicitIdentity && !identity) {
    throw new Error("Configure a VoxaGame Developer ID Application identity before packaging for macOS installation");
  }
  if (configuredTeam && identity && configuredTeam !== identity.team) {
    throw new Error("The local VoxaGame signing identity belongs to a different Apple Developer team");
  }
  const team = configuredTeam || identity?.team;
  if (!team) throw new Error("Configure the expected VoxaGame Apple Developer Team ID before signing");
  return { team, name: explicitIdentity ? name : identity.certificate };
}

export async function verifyMacApp(appPath, expectedTeam) {
  if (!expectedTeam || !teamIdPattern.test(expectedTeam)) {
    throw new Error("Configure the expected VoxaGame Apple Developer Team ID before verifying");
  }
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  try {
    const { stdout } = await run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plistPath]);
    if (stdout.trim() !== appId) throw new Error("Bundle identifier mismatch");
  } catch {
    throw new Error("Expected the com.pressmake.desktop macOS app bundle");
  }
  try {
    const { stdout } = await run("/usr/bin/plutil", ["-extract", "CFBundleName", "raw", "-o", "-", plistPath]);
    if (stdout.trim() !== expectedBundleName) throw new Error("Bundle name mismatch");
  } catch {
    throw new Error(
      `Expected CFBundleName to be "${expectedBundleName}" (required for macOS Keychain "${expectedBundleName} Safe Storage" stability)`,
    );
  }

  try {
    const { stderr: signature } = await run("/usr/bin/codesign", ["-dv", "--verbose=2", appPath]);
    const team = signature.match(/^TeamIdentifier=([A-Z0-9]{10})$/m)?.[1];
    if (team !== expectedTeam) throw new Error("Signing team mismatch");
    const { stdout: requirements } = await run("/usr/bin/codesign", ["-d", "-r-", appPath]);
    const actual = requirements.match(/^designated => (.+)$/m)?.[1].replaceAll("/* exists */", "exists");
    const expected = [
      `identifier "${appId}"`,
      "anchor apple generic",
      `certificate 1[field.${developerIdIntermediate}] exists`,
      `certificate leaf[field.${developerIdApplication}] exists`,
      `certificate leaf[subject.OU] = "${team}"`,
    ].join(" and ");
    if (actual !== expected) throw new Error("Designated requirement mismatch");

    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--all-architectures", appPath]);
    await run("/usr/bin/codesign", ["--verify", "-R", `=${expected}`, appPath]);
    return team;
  } catch (error) {
    // codesign diagnostics can include the certificate's identity. Report the failed check without it.
    if (error.message === "Signing team mismatch" || error.message === "Designated requirement mismatch") {
      throw new Error(`Invalid VoxaGame signature. ${error.message}.`);
    }
    throw new Error("VoxaGame failed macOS signature verification");
  }
}

export async function verifyMacDmg(dmgPath, expectedTeam) {
  if (!expectedTeam || !teamIdPattern.test(expectedTeam)) {
    throw new Error("Configure the expected VoxaGame Apple Developer Team ID before verifying");
  }
  try {
    const { stderr: signature } = await run("/usr/bin/codesign", ["-dv", "--verbose=2", dmgPath]);
    const team = signature.match(/^TeamIdentifier=([A-Z0-9]{10})$/m)?.[1];
    if (team !== expectedTeam) throw new Error("Signing team mismatch");
    if (!/^Authority=Developer ID Application:/m.test(signature)) {
      throw new Error("Missing Developer ID Application authority");
    }
    if (!/^Timestamp=\S+/m.test(signature)) {
      throw new Error("Missing secure timestamp");
    }
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", dmgPath]);
    return team;
  } catch (error) {
    if (
      error.message === "Signing team mismatch" ||
      error.message === "Missing Developer ID Application authority" ||
      error.message === "Missing secure timestamp"
    ) {
      throw new Error(`Invalid VoxaGame DMG signature. ${error.message}.`);
    }
    throw new Error("VoxaGame DMG failed macOS signature verification");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [targetPath] = process.argv.slice(2);
    if (!targetPath) throw new Error("Usage: node verify-mac-app.mjs <VoxaGame.app|VoxaGame.dmg>");
    const team = configuredSigningTeam(process.env) || (await readLocalSigningIdentity())?.team;
    const resolvedPath = path.resolve(targetPath);
    if (resolvedPath.toLowerCase().endsWith(".dmg")) {
      await verifyMacDmg(resolvedPath, team);
      console.log("Verified VoxaGame DMG Developer ID signature and secure timestamp");
    } else {
      await verifyMacApp(resolvedPath, team);
      console.log("Verified VoxaGame Developer ID signature, designated requirement and nested code");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
