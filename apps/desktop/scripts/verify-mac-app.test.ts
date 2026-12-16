import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import notarizeMacApp from "./notarize-mac.mjs";
import {
  EXPECTED_MAC_BUNDLE_IDENTIFIER,
  EXPECTED_MAC_BUNDLE_NAME,
  resolveMacSigning,
  verifyMacApp,
  verifyMacDmg,
} from "./verify-mac-app.mjs";

const { run, readFile } = vi.hoisted(() => ({ run: vi.fn(), readFile: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("node:fs/promises", () => ({ readFile }));
vi.mock("node:util", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:util")>()),
  promisify: () => run,
}));

const bundle = "/tmp/VoxaGame.app";
const team = "AAAAA00000";
const stableRequirement =
  'identifier "com.pressmake.desktop" and anchor apple generic ' +
  "and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ " +
  "and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ " +
  `and certificate leaf[subject.OU] = "${team}"`;

beforeEach(() => {
  run.mockReset();
  readFile.mockReset();
  run.mockImplementation(async (_binary: string, args: string[]) => {
    if (args[0] === "-extract" && args[1] === "CFBundleIdentifier") return { stdout: "com.pressmake.desktop\n" };
    if (args[0] === "-extract" && args[1] === "CFBundleName") return { stdout: "VoxaGame\n" };
    if (args[0] === "-dv") return { stderr: `TeamIdentifier=${team}\n` };
    if (args[0] === "-d") return { stdout: `designated => ${stableRequirement}\n` };
    return {};
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("macOS installation signature gate", () => {
  it("checks the signed bundle, Keychain-stable Info.plist invariants, and every architecture against a stable Developer ID requirement", async () => {
    await expect(verifyMacApp(bundle, team)).resolves.toBe(team);
    expect(run).toHaveBeenCalledWith("/usr/bin/plutil", [
      "-extract", "CFBundleIdentifier", "raw", "-o", "-", path.join(bundle, "Contents", "Info.plist"),
    ]);
    expect(run).toHaveBeenCalledWith("/usr/bin/plutil", [
      "-extract", "CFBundleName", "raw", "-o", "-", path.join(bundle, "Contents", "Info.plist"),
    ]);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
      "--verify", "--deep", "--strict", "--all-architectures", bundle,
    ]);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
      "--verify", "-R", `=${stableRequirement.replaceAll("/* exists */", "exists")}`, bundle,
    ]);
  });

  it("rejects preview identifiers, renamed CFBundleName, and signatures from a different team", async () => {
    run.mockResolvedValueOnce({ stdout: "com.pressmake.preview\n" });
    await expect(verifyMacApp(bundle, team)).rejects.toThrow("Expected the com.pressmake.desktop");

    run.mockResolvedValueOnce({ stdout: "com.pressmake.desktop\n" })
      .mockResolvedValueOnce({ stdout: "Press Make\n" });
    await expect(verifyMacApp(bundle, team)).rejects.toThrow(
      'Expected CFBundleName to be "VoxaGame" (required for macOS Keychain "VoxaGame Safe Storage" stability)',
    );

    run.mockResolvedValueOnce({ stdout: "com.pressmake.desktop\n" })
      .mockRejectedValueOnce(new Error("CFBundleName missing"));
    await expect(verifyMacApp(bundle, team)).rejects.toThrow('Expected CFBundleName to be "VoxaGame"');

    await expect(verifyMacApp(bundle, "BBBBB11111")).rejects.toThrow("Signing team mismatch");
  });

  it("locks electron-builder.yml and stage-app.mjs to Keychain-stable appId and productName", () => {
    const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
    const desktopDir = path.join(scriptsDir, "..");
    const builderYaml = readFileSync(path.join(desktopDir, "electron-builder.yml"), "utf8");
    const stageScript = readFileSync(path.join(scriptsDir, "stage-app.mjs"), "utf8");

    expect(builderYaml).toMatch(new RegExp(`^appId:\\s*${EXPECTED_MAC_BUNDLE_IDENTIFIER}\\s*$`, "m"));
    expect(builderYaml).toMatch(new RegExp(`^productName:\\s*${EXPECTED_MAC_BUNDLE_NAME}\\s*$`, "m"));
    expect(stageScript).toContain(`productName: "${EXPECTED_MAC_BUNDLE_NAME}"`);
  });

  it("requires a trusted team before inspecting the incoming bundle", async () => {
    await expect(verifyMacApp(bundle, undefined)).rejects.toThrow("Configure the expected");
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects an ad hoc signature or a requirement tied to one code hash", async () => {
    run.mockResolvedValueOnce({ stdout: "com.pressmake.desktop" })
      .mockResolvedValueOnce({ stdout: "VoxaGame" })
      .mockResolvedValueOnce({ stderr: "Signature=adhoc\nTeamIdentifier=not set\n" });
    await expect(verifyMacApp(bundle, team)).rejects.toThrow("Signing team mismatch");

    run.mockResolvedValueOnce({ stdout: "com.pressmake.desktop" })
      .mockResolvedValueOnce({ stdout: "VoxaGame" })
      .mockResolvedValueOnce({ stderr: `TeamIdentifier=${team}\n` })
      .mockResolvedValueOnce({ stdout: "designated => cdhash H\"0000000000000000000000000000000000000000\"\n" });
    await expect(verifyMacApp(bundle, team)).rejects.toThrow("Designated requirement mismatch");
  });

  it("rejects tampered nested code and hides certificate information in system errors", async () => {
    run.mockResolvedValueOnce({ stdout: "com.pressmake.desktop" })
      .mockResolvedValueOnce({ stdout: "VoxaGame" })
      .mockResolvedValueOnce({ stderr: `TeamIdentifier=${team}\n` })
      .mockResolvedValueOnce({ stdout: `designated => ${stableRequirement}\n` })
      .mockRejectedValueOnce(new Error("nested signature invalid, Developer ID Application: fixture signatory"));
    await expect(verifyMacApp(bundle, team)).rejects.toThrow(/^VoxaGame failed macOS signature verification$/);
  });

  it("verifies a signed DMG has matching Team ID, Developer ID authority, secure timestamp, and deep strict validity", async () => {
    const dmg = "/tmp/VoxaGame-0.1.0-mac-arm64.dmg";
    run.mockReset();
    run.mockImplementation(async (_binary: string, args: string[]) => {
      if (args[0] === "-dv") {
        return {
          stderr: [
            `Authority=Developer ID Application: Fixture (${team})`,
            "Authority=Developer ID Certification Authority",
            "Authority=Apple Root CA",
            "Timestamp=Dec 15, 2026 at 11:30:00",
            `TeamIdentifier=${team}`,
          ].join("\n"),
        };
      }
      return {};
    });

    await expect(verifyMacDmg(dmg, team)).resolves.toBe(team);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", ["-dv", "--verbose=2", dmg]);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", ["--verify", "--deep", "--strict", dmg]);

    await expect(verifyMacDmg(dmg, undefined)).rejects.toThrow("Configure the expected");
    await expect(verifyMacDmg(dmg, "BBBBB11111")).rejects.toThrow("Signing team mismatch");

    run.mockResolvedValueOnce({
      stderr: `Authority=Apple Development: Fixture (${team})\nTimestamp=Dec 15, 2026 at 11:30:00\nTeamIdentifier=${team}\n`,
    });
    await expect(verifyMacDmg(dmg, team)).rejects.toThrow("Missing Developer ID Application authority");

    run.mockResolvedValueOnce({
      stderr: `Authority=Developer ID Application: Fixture (${team})\nSigned Time=Dec 15, 2026 at 11:30:00\nTeamIdentifier=${team}\n`,
    });
    await expect(verifyMacDmg(dmg, team)).rejects.toThrow("Missing secure timestamp");

    run.mockResolvedValueOnce({
      stderr: `Authority=Developer ID Application: Fixture (${team})\nTimestamp=Dec 15, 2026 at 11:30:00\nTeamIdentifier=${team}\n`,
    }).mockRejectedValueOnce(new Error("sealed resource missing, Developer ID Application: secret"));
    await expect(verifyMacDmg(dmg, team)).rejects.toThrow(/^VoxaGame DMG failed macOS signature verification$/);
  });

  it("lets the certificate-free macOS CI smoke build run even when electron-builder calls afterSign", async () => {
    vi.stubEnv("CSC_IDENTITY_AUTO_DISCOVERY", "false");
    vi.stubEnv("CSC_NAME", undefined);
    vi.stubEnv("CSC_LINK", undefined);
    await notarizeMacApp({ electronPlatformName: "darwin", packager: { forceCodeSigning: false } });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("macOS signing configuration", () => {
  it("keeps the certificate-free path explicit and fails closed when release signing is unconfigured", async () => {
    readFile.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    await expect(resolveMacSigning({ CSC_IDENTITY_AUTO_DISCOVERY: "false" })).resolves.toBeNull();
    expect(readFile).not.toHaveBeenCalled();
    await expect(resolveMacSigning({})).rejects.toThrow("Configure a VoxaGame Developer ID");
    await expect(resolveMacSigning({ CSC_LINK: "fixture-p12" })).rejects.toThrow("Configure the expected");
    await expect(resolveMacSigning({ CSC_NAME: "-" })).rejects.toThrow("require Developer ID");
    expect(run).not.toHaveBeenCalled();
  });

  it("selects a rotated local certificate while keeping the trusted team", async () => {
    const certificate = "B".repeat(40);
    readFile.mockResolvedValue(certificate);
    run.mockResolvedValueOnce({
      stdout: `  1) ${certificate} "Developer ID Application: Fixture (${team})"\n`,
    });
    await expect(resolveMacSigning({ PRESSMAKE_MAC_EXPECTED_TEAM: team }))
      .resolves.toEqual({ name: certificate, team });
  });

  it("rejects a local certificate from a different team", async () => {
    const certificate = "C".repeat(40);
    readFile.mockResolvedValue(certificate);
    run.mockResolvedValueOnce({
      stdout: `  1) ${certificate} "Developer ID Application: Fixture (BBBBB11111)"\n`,
    });
    await expect(resolveMacSigning({ PRESSMAKE_MAC_EXPECTED_TEAM: team })).rejects.toThrow("different Apple Developer team");
  });

  it("uses explicit credentials for a trusted team without requiring the previous certificate", async () => {
    await expect(resolveMacSigning({ CSC_LINK: "fixture-p12", PRESSMAKE_MAC_EXPECTED_TEAM: team }))
      .resolves.toEqual({ name: undefined, team });
    expect(readFile).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});
