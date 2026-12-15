import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, existsSyncMock, renameMock, rmMock, verifyMacAppMock, verifyMacDmgMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  existsSyncMock: vi.fn(),
  renameMock: vi.fn(),
  rmMock: vi.fn(),
  verifyMacAppMock: vi.fn(),
  verifyMacDmgMock: vi.fn(),
}));

vi.mock("node:child_process", () => ({ spawn: spawnMock }));
vi.mock("node:fs", () => ({ existsSync: existsSyncMock }));
vi.mock("node:fs/promises", () => ({ rename: renameMock, rm: rmMock }));
vi.mock("./verify-mac-app.mjs", () => ({
  verifyMacApp: verifyMacAppMock,
  verifyMacDmg: verifyMacDmgMock,
}));

import notarizeMacApp, {
  afterAllArtifactBuild,
  artifactBuildCompleted,
  buildNotarytoolSubmitArgs,
  MAC_CAFFEINATE_BIN,
  MAC_SKIP_NOTARIZE_ENV,
  notarizeAndStapleMacDistArtifacts,
  resetMacBuildHookState,
  resolveMacNotarizationConfig,
  wrapNotaryCommandWithCaffeinate,
} from "./notarize-mac.mjs";

function makeSpawnResult({ code = 0, stdout = "", stderr = "" } = {}) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stderr: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.stderr = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  child.kill = vi.fn();
  queueMicrotask(() => {
    if (stdout) child.stdout.emit("data", stdout);
    if (stderr) child.stderr.emit("data", stderr);
    child.emit("close", code, null);
  });
  return child;
}

const signedContext = {
  electronPlatformName: "darwin",
  arch: 3, // Arch.arm64
  appOutDir: "/tmp/release/signed/mac-arm64",
  packager: {
    forceCodeSigning: true,
    platform: { name: "mac", nodeName: "darwin" },
    appInfo: { productFilename: "VoxaGame" },
    computeAppOutDir: (outDir: string) => path.join(outDir, "mac-arm64"),
  },
};

const expectedAppPath = path.join(signedContext.appOutDir, "VoxaGame.app");
const expectedDmgPath = "/tmp/release/signed/VoxaGame-0.1.0-mac-arm64.dmg";
const expectedZipPath = "/tmp/release/signed/VoxaGame-0.1.0-mac-arm64.zip";

beforeEach(() => {
  resetMacBuildHookState();
  spawnMock.mockReset();
  existsSyncMock.mockReset();
  renameMock.mockReset();
  rmMock.mockReset();
  verifyMacAppMock.mockReset();
  verifyMacDmgMock.mockReset();
  spawnMock.mockImplementation(() => makeSpawnResult());
  existsSyncMock.mockReturnValue(true);
  renameMock.mockResolvedValue(undefined);
  rmMock.mockResolvedValue(undefined);
  verifyMacAppMock.mockResolvedValue("63ALH54858");
  verifyMacDmgMock.mockResolvedValue("63ALH54858");
});

afterEach(() => {
  resetMacBuildHookState();
  vi.unstubAllEnvs();
});

describe("notarize-mac hook and shared notarization gating", () => {
  it("resolves notarization config consistently for keychain profiles, API keys, Apple ID creds, and explicit skip opt-out", () => {
    expect(resolveMacNotarizationConfig({ APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary" })).toMatchObject({
      authMode: "keychain-profile",
      hasCredentials: true,
      skipNotarize: false,
      shouldNotarize: true,
    });
    expect(
      resolveMacNotarizationConfig({
        APPLE_API_KEY: "/tmp/AuthKey_ABC123.p8",
        APPLE_API_KEY_ID: "ABC1234567",
        APPLE_API_ISSUER: "00000000-1111-2222-3333-444444444444",
      }),
    ).toMatchObject({
      authMode: "api-key",
      hasCredentials: true,
      skipNotarize: false,
      shouldNotarize: true,
    });
    expect(
      resolveMacNotarizationConfig({
        APPLE_API_KEY: "/tmp/AuthKey_ABC123.p8",
        APPLE_API_KEY_ID: "ABC1234567",
      }),
    ).toMatchObject({
      authMode: "api-key",
      hasCredentials: true,
      shouldNotarize: true,
    });
    expect(resolveMacNotarizationConfig({ APPLE_API_KEY: "/tmp/AuthKey_only.p8" })).toMatchObject({
      authMode: null,
      hasCredentials: false,
      shouldNotarize: false,
    });
    expect(
      resolveMacNotarizationConfig({
        APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary",
        [MAC_SKIP_NOTARIZE_ENV]: "1",
      }),
    ).toMatchObject({
      authMode: "keychain-profile",
      hasCredentials: true,
      skipNotarize: true,
      shouldNotarize: false,
    });
    expect(
      resolveMacNotarizationConfig({
        APPLE_ID: "dev@example.com",
        APPLE_APP_SPECIFIC_PASSWORD: "secret",
        APPLE_TEAM_ID: "63ALH54858",
      }),
    ).toMatchObject({
      authMode: "apple-id",
      hasCredentials: true,
      skipNotarize: false,
      shouldNotarize: true,
    });
    expect(resolveMacNotarizationConfig({ APPLE_ID: "partial-only" })).toMatchObject({
      authMode: null,
      hasCredentials: false,
      skipNotarize: false,
      shouldNotarize: false,
    });
  });

  it("builds notarytool submit arguments for keychain profile, API key, and Apple ID modes", () => {
    expect(
      buildNotarytoolSubmitArgs(
        expectedDmgPath,
        resolveMacNotarizationConfig({
          APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary",
          APPLE_KEYCHAIN: "/tmp/login.keychain-db",
        }),
      ),
    ).toEqual([
      "notarytool",
      "submit",
      expectedDmgPath,
      "--keychain-profile",
      "pressmake-notary",
      "--keychain",
      "/tmp/login.keychain-db",
      "--wait",
    ]);

    expect(
      buildNotarytoolSubmitArgs(
        expectedDmgPath,
        resolveMacNotarizationConfig({
          APPLE_API_KEY: "/tmp/AuthKey.p8",
          APPLE_API_KEY_ID: "KEYID12345",
          APPLE_API_ISSUER: "issuer-uuid",
        }),
      ),
    ).toEqual([
      "notarytool",
      "submit",
      expectedDmgPath,
      "--key",
      "/tmp/AuthKey.p8",
      "--key-id",
      "KEYID12345",
      "--issuer",
      "issuer-uuid",
      "--wait",
    ]);

    expect(
      buildNotarytoolSubmitArgs(
        expectedDmgPath,
        resolveMacNotarizationConfig({
          APPLE_ID: "dev@example.com",
          APPLE_APP_SPECIFIC_PASSWORD: "secret",
          APPLE_TEAM_ID: "63ALH54858",
        }),
      ),
    ).toEqual([
      "notarytool",
      "submit",
      expectedDmgPath,
      "--apple-id",
      "dev@example.com",
      "--password",
      "secret",
      "--team-id",
      "63ALH54858",
      "--wait",
    ]);
  });

  it("wraps notarytool with /usr/bin/caffeinate -i only on macOS when caffeinate exists", () => {
    expect(
      wrapNotaryCommandWithCaffeinate("xcrun", ["notarytool", "submit", expectedDmgPath, "--wait"], {
        platform: "darwin",
        exists: (bin: string) => bin === MAC_CAFFEINATE_BIN,
      }),
    ).toEqual({
      command: MAC_CAFFEINATE_BIN,
      args: ["-i", "xcrun", "notarytool", "submit", expectedDmgPath, "--wait"],
    });

    expect(
      wrapNotaryCommandWithCaffeinate("xcrun", ["notarytool", "submit", expectedDmgPath, "--wait"], {
        platform: "darwin",
        exists: () => false,
      }),
    ).toEqual({
      command: "xcrun",
      args: ["notarytool", "submit", expectedDmgPath, "--wait"],
    });

    expect(
      wrapNotaryCommandWithCaffeinate("xcrun", ["notarytool", "submit", expectedDmgPath, "--wait"], {
        platform: "linux",
        exists: () => true,
      }),
    ).toEqual({
      command: "xcrun",
      args: ["notarytool", "submit", expectedDmgPath, "--wait"],
    });
  });

  it("verifies Developer ID signature and submits + staples + validates directly when no .dmg target is present", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "");

    await notarizeMacApp(signedContext);

    expect(verifyMacAppMock).toHaveBeenCalledTimes(1);
    expect(verifyMacAppMock).toHaveBeenCalledWith(expectedAppPath, "63ALH54858");
    expect(spawnMock).toHaveBeenCalledTimes(4);
    expect(spawnMock.mock.calls[0]?.[0]).toBe("ditto");
    const notaryCall = spawnMock.mock.calls[1];
    if (process.platform === "darwin") {
      expect(notaryCall?.[0]).toBe(MAC_CAFFEINATE_BIN);
      expect(notaryCall?.[1]).toEqual(
        expect.arrayContaining(["-i", "xcrun", "notarytool", "submit", "--keychain-profile", "pressmake-notary", "--wait"]),
      );
    } else {
      expect(notaryCall?.[0]).toBe("xcrun");
      expect(notaryCall?.[1]).toEqual(
        expect.arrayContaining(["notarytool", "submit", "--keychain-profile", "pressmake-notary", "--wait"]),
      );
    }
    expect(spawnMock.mock.calls[2]).toEqual(
      expect.arrayContaining(["xcrun", ["stapler", "staple", expectedAppPath]]),
    );
    expect(spawnMock.mock.calls[3]).toEqual(
      expect.arrayContaining(["xcrun", ["stapler", "validate", expectedAppPath]]),
    );
    expect(rmMock).toHaveBeenCalledTimes(1);
  });

  it("defers afterSign notarization when a .dmg target is part of the build so only one upload occurs", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "");

    await notarizeMacApp({
      ...signedContext,
      targets: [{ name: "dmg" }, { name: "zip" }],
    });

    expect(verifyMacAppMock).toHaveBeenCalledTimes(1);
    expect(verifyMacAppMock).toHaveBeenCalledWith(expectedAppPath, "63ALH54858");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("signs built .dmg with Developer ID + --force --timestamp (including CSC_LINK temporary keychain fallback) and verifies it", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("CSC_NAME", "A".repeat(40));

    // Sidecar .blockmap files emitted by electron-builder under dmg/zip targets must be ignored.
    await artifactBuildCompleted({
      file: `${expectedDmgPath}.blockmap`,
      arch: 3,
      target: { name: "dmg", outDir: "/tmp/release/signed" },
      packager: signedContext.packager,
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(verifyMacDmgMock).not.toHaveBeenCalled();

    await artifactBuildCompleted({
      file: expectedDmgPath,
      arch: 3,
      target: { name: "dmg", outDir: "/tmp/release/signed" },
      packager: signedContext.packager,
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]?.[0]).toBe("/usr/bin/codesign");
    expect(spawnMock.mock.calls[0]?.[1]).toEqual([
      "--force",
      "--timestamp",
      "--sign",
      "A".repeat(40),
      expectedDmgPath,
    ]);
    expect(verifyMacDmgMock).toHaveBeenCalledWith(expectedDmgPath, "63ALH54858");

    // CSC_LINK-only CI path without CSC_NAME resolves SHA-1 from the temporary keychain.
    spawnMock.mockReset();
    verifyMacDmgMock.mockReset();
    verifyMacDmgMock.mockResolvedValue("63ALH54858");
    const ciHash = "B".repeat(40);
    spawnMock
      .mockImplementationOnce(() =>
        makeSpawnResult({
          stdout: `  1) ${ciHash} "Developer ID Application: Fixture (63ALH54858)"\n`,
        }),
      )
      .mockImplementationOnce(() => makeSpawnResult());
    vi.stubEnv("CSC_NAME", "");
    vi.stubEnv("CSC_LINK", "base64-p12");

    await artifactBuildCompleted({
      file: expectedDmgPath,
      arch: 3,
      target: { name: "dmg", outDir: "/tmp/release/signed" },
      packager: {
        ...signedContext.packager,
        codeSigningInfo: { value: Promise.resolve({ keychainFile: "/tmp/ci-temp.keychain" }) },
      },
    });

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[0]?.[0]).toBe("/usr/bin/security");
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(["find-identity", "-v", "-p", "codesigning", "/tmp/ci-temp.keychain"]);
    expect(spawnMock.mock.calls[1]?.[0]).toBe("/usr/bin/codesign");
    expect(spawnMock.mock.calls[1]?.[1]).toEqual([
      "--force",
      "--timestamp",
      "--sign",
      ciHash,
      "--keychain",
      "/tmp/ci-temp.keychain",
      expectedDmgPath,
    ]);
    expect(verifyMacDmgMock).toHaveBeenCalledWith(expectedDmgPath, "63ALH54858");
  });

  it("submits .dmg once, staples & validates both .dmg and .app, and refreshes .zip from the stapled .app", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("CSC_NAME", "A".repeat(40));
    vi.stubEnv("APPLE_API_KEY", "/tmp/AuthKey.p8");
    vi.stubEnv("APPLE_API_KEY_ID", "KEYID12345");
    vi.stubEnv("APPLE_API_ISSUER", "issuer-uuid");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "");

    const result = await notarizeAndStapleMacDistArtifacts({
      appPath: expectedAppPath,
      dmgPath: expectedDmgPath,
      zipPath: expectedZipPath,
      env: process.env,
      platform: "darwin",
      exists: (bin: string) => bin === MAC_CAFFEINATE_BIN,
      stapleRetryCount: 1,
      stapleRetryDelayMs: 0,
    });

    expect(result).toEqual({
      notarized: true,
      mode: "dmg",
      stapledDmg: expectedDmgPath,
      stapledApp: expectedAppPath,
      refreshedZip: expectedZipPath,
    });

    expect(spawnMock).toHaveBeenCalledTimes(6);
    expect(spawnMock.mock.calls[0]?.[0]).toBe(MAC_CAFFEINATE_BIN);
    expect(spawnMock.mock.calls[0]?.[1]).toEqual([
      "-i",
      "xcrun",
      "notarytool",
      "submit",
      expectedDmgPath,
      "--key",
      "/tmp/AuthKey.p8",
      "--key-id",
      "KEYID12345",
      "--issuer",
      "issuer-uuid",
      "--wait",
    ]);
    expect(spawnMock.mock.calls[1]?.[1]).toEqual(["stapler", "staple", expectedDmgPath]);
    expect(spawnMock.mock.calls[2]?.[1]).toEqual(["stapler", "validate", expectedDmgPath]);
    expect(spawnMock.mock.calls[3]?.[1]).toEqual(["stapler", "staple", expectedAppPath]);
    expect(spawnMock.mock.calls[4]?.[1]).toEqual(["stapler", "validate", expectedAppPath]);
    expect(spawnMock.mock.calls[5]?.[0]).toBe("ditto");
    expect(spawnMock.mock.calls[5]?.[1]).toEqual([
      "-c",
      "-k",
      "--keepParent",
      expectedAppPath,
      expect.stringContaining(`${expectedZipPath}.stapled-`),
    ]);
    expect(renameMock).toHaveBeenCalledTimes(1);
    expect(renameMock).toHaveBeenCalledWith(
      expect.stringContaining(`${expectedZipPath}.stapled-`),
      expectedZipPath,
    );
  });

  it("fails closed when notarytool exits 0 with a non-Accepted status and retries transient stapler propagation lag", async () => {
    spawnMock.mockImplementationOnce(() =>
      makeSpawnResult({
        code: 0,
        stdout: "Processing complete\n  id: 1234\n  status: Invalid\n",
      }),
    );

    await expect(
      notarizeAndStapleMacDistArtifacts({
        appPath: expectedAppPath,
        dmgPath: expectedDmgPath,
        env: { APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary" },
        platform: "darwin",
        exists: () => false,
      }),
    ).rejects.toThrow(/status: Invalid/i);

    // Retry transient stapler CloudKit lag before succeeding.
    spawnMock.mockReset();
    spawnMock
      .mockImplementationOnce(() => makeSpawnResult({ code: 0, stdout: "  status: Accepted\n" }))
      .mockImplementationOnce(() => makeSpawnResult({ code: 65, stderr: "CloudKit query failed" }))
      .mockImplementationOnce(() => makeSpawnResult({ code: 0 }))
      .mockImplementationOnce(() => makeSpawnResult({ code: 0 }))
      .mockImplementationOnce(() => makeSpawnResult({ code: 0 }))
      .mockImplementationOnce(() => makeSpawnResult({ code: 0 }));

    const retried = await notarizeAndStapleMacDistArtifacts({
      appPath: expectedAppPath,
      dmgPath: expectedDmgPath,
      env: { APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary" },
      platform: "darwin",
      exists: () => false,
      stapleRetryCount: 2,
      stapleRetryDelayMs: 0,
    });
    expect(retried.notarized).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(6);
  });

  it("still enforces Developer ID deep signature verification while skipping Apple notarization when PRESSMAKE_MAC_SKIP_NOTARIZE=1", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "1");

    await notarizeMacApp(signedContext);
    await afterAllArtifactBuild({
      outDir: "/tmp/release/signed",
      artifactPaths: [expectedDmgPath, expectedZipPath],
      platformToTargets: new Map([[{ name: "mac", nodeName: "darwin" }, new Map()]]),
      configuration: { forceCodeSigning: true, productName: "VoxaGame" },
    });

    expect(verifyMacAppMock).toHaveBeenCalledTimes(1);
    expect(verifyMacAppMock).toHaveBeenCalledWith(expectedAppPath, "63ALH54858");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("fails closed when Developer ID signature verification fails even if notarization is skipped", async () => {
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", "63ALH54858");
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "1");
    verifyMacAppMock.mockRejectedValueOnce(new Error("Invalid VoxaGame signature. Signing team mismatch."));

    await expect(notarizeMacApp(signedContext)).rejects.toThrow("Signing team mismatch");
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
