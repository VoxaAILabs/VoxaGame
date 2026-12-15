import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type * as FsType from "node:fs";
import type * as FsPromisesType from "node:fs/promises";
import os from "node:os";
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

const actualFsPromise = vi.importActual<typeof FsType>("node:fs");
const actualFsPromisesPromise = vi.importActual<typeof FsPromisesType>("node:fs/promises");

vi.mock("node:child_process", () => ({ spawn: spawnMock }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: existsSyncMock,
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: renameMock,
    rm: rmMock,
  };
});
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
  refreshMacZipFromApp,
  resetMacBuildHookState,
  resolveMacNotarizationConfig,
  syncMacUpdateMetadataForArtifacts,
  syncMacUpdateMetadataInDir,
  updateMacUpdateMetadataYaml,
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

describe("latest-mac.yml checksum sync after macOS .zip refresh and stapling", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const realFsPromises = await actualFsPromisesPromise;
    const dir = await realFsPromises.mkdtemp(path.join(os.tmpdir(), "voxa-notarize-yml-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    const realFsPromises = await actualFsPromisesPromise;
    for (const dir of tempDirs.splice(0)) {
      await realFsPromises.rm(dir, { recursive: true, force: true });
    }
  });

  it("updates matching files[] entry and top-level path/sha512/size while preserving other arch entries and removing stale blockMapSize", () => {
    const initialYaml = [
      "version: 0.2.0",
      "files:",
      "  - url: VoxaGame-0.2.0-mac-arm64.zip",
      "    sha512: OLD_ARM64_ZIP_SHA==",
      "    size: 111111",
      "    blockMapSize: 4096",
      "  - url: VoxaGame-0.2.0-mac-x64.zip",
      "    sha512: KEEP_X64_ZIP_SHA==",
      "    size: 222222",
      "    blockMapSize: 5120",
      "  - url: VoxaGame-0.2.0-mac-arm64.dmg",
      "    sha512: OLD_ARM64_DMG_SHA==",
      "    size: 333333",
      "    blockMapSize: 6144",
      "path: VoxaGame-0.2.0-mac-arm64.zip",
      "sha512: OLD_ARM64_ZIP_SHA==",
      "size: 111111",
      "releaseDate: '2026-12-15T12:00:00.000Z'",
      "",
    ].join("\n");

    const updated = updateMacUpdateMetadataYaml(initialYaml, [
      {
        fileName: "VoxaGame-0.2.0-mac-arm64.zip",
        sha512: "NEW_ARM64_ZIP_SHA==",
        size: 987654,
        removeBlockMapSize: true,
      },
    ]);

    expect(updated.changed).toBe(true);
    expect(updated.updatedFiles).toEqual(["VoxaGame-0.2.0-mac-arm64.zip"]);
    expect(updated.text).toBe(
      [
        "version: 0.2.0",
        "files:",
        "  - url: VoxaGame-0.2.0-mac-arm64.zip",
        "    sha512: NEW_ARM64_ZIP_SHA==",
        "    size: 987654",
        "  - url: VoxaGame-0.2.0-mac-x64.zip",
        "    sha512: KEEP_X64_ZIP_SHA==",
        "    size: 222222",
        "    blockMapSize: 5120",
        "  - url: VoxaGame-0.2.0-mac-arm64.dmg",
        "    sha512: OLD_ARM64_DMG_SHA==",
        "    size: 333333",
        "    blockMapSize: 6144",
        "path: VoxaGame-0.2.0-mac-arm64.zip",
        "sha512: NEW_ARM64_ZIP_SHA==",
        "size: 987654",
        "releaseDate: '2026-12-15T12:00:00.000Z'",
        "",
      ].join("\n"),
    );
  });

  it("refreshes .zip via ditto, atomically updates latest-mac.yml with recomputed sha512/size, and removes stale .zip.blockmap", async () => {
    const realFs = await actualFsPromise;
    const realFsPromises = await actualFsPromisesPromise;
    const dir = await makeTempDir();
    const appPath = path.join(dir, "mac-arm64", "VoxaGame.app");
    const zipPath = path.join(dir, "VoxaGame-0.2.0-mac-arm64.zip");
    const blockmapPath = `${zipPath}.blockmap`;
    const dmgPath = path.join(dir, "VoxaGame-0.2.0-mac-arm64.dmg");
    const metadataPath = path.join(dir, "latest-mac.yml");

    await realFsPromises.writeFile(zipPath, "old-pre-staple-zip-bytes");
    await realFsPromises.writeFile(blockmapPath, "stale-blockmap-bytes");
    await realFsPromises.writeFile(dmgPath, "dmg-bytes");
    await realFsPromises.writeFile(
      metadataPath,
      [
        "version: 0.2.0",
        "files:",
        "  - url: VoxaGame-0.2.0-mac-arm64.zip",
        "    sha512: STALE_HASH==",
        "    size: 24",
        "    blockMapSize: 20",
        "  - url: VoxaGame-0.2.0-mac-arm64.dmg",
        "    sha512: DMG_HASH==",
        "    size: 9",
        "path: VoxaGame-0.2.0-mac-arm64.zip",
        "sha512: STALE_HASH==",
        "releaseDate: '2026-12-15T12:00:00.000Z'",
        "",
      ].join("\n"),
      "utf8",
    );

    const newZipPayload = Buffer.from("refreshed-stapled-app-zip-payload-v0.2.0-with-offline-ticket");
    const expectedSha512 = createHash("sha512").update(newZipPayload).digest("base64");

    existsSyncMock.mockImplementation((p: FsType.PathLike) => realFs.existsSync(p));
    renameMock.mockImplementation((from: FsType.PathLike, to: FsType.PathLike) =>
      realFsPromises.rename(from, to),
    );
    rmMock.mockImplementation((target: FsType.PathLike, opts?: FsType.RmOptions) =>
      realFsPromises.rm(target, opts),
    );
    spawnMock.mockImplementation((cmd: string, args: string[]) => {
      if (cmd === "ditto") {
        const outTmpZip = args[4]!;
        realFs.writeFileSync(outTmpZip, newZipPayload);
      }
      return makeSpawnResult();
    });

    await refreshMacZipFromApp(appPath, zipPath);

    expect(realFs.existsSync(blockmapPath)).toBe(false);
    expect(await realFsPromises.readFile(zipPath)).toEqual(newZipPayload);

    const updatedYaml = await realFsPromises.readFile(metadataPath, "utf8");
    expect(updatedYaml).toContain(`    sha512: ${expectedSha512}`);
    expect(updatedYaml).toContain(`    size: ${newZipPayload.byteLength}`);
    expect(updatedYaml).toContain(`path: VoxaGame-0.2.0-mac-arm64.zip\nsha512: ${expectedSha512}`);
    expect(updatedYaml).not.toContain("blockMapSize:");
    expect(updatedYaml).toContain("sha512: DMG_HASH==");
    // Ensure no leftover temp files in directory
    const leftovers = (await realFsPromises.readdir(dir)).filter((name) => name.includes(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("reconciles drifted checksums in latest-mac.yml post-build while keeping matching artifacts and their blockmaps untouched", async () => {
    const realFs = await actualFsPromise;
    const realFsPromises = await actualFsPromisesPromise;
    const dir = await makeTempDir();
    const armZip = path.join(dir, "VoxaGame-0.2.0-mac-arm64.zip");
    const x64Zip = path.join(dir, "VoxaGame-0.2.0-mac-x64.zip");
    const armBytes = Buffer.from("stapled-arm64-zip-new-content");
    const x64Bytes = Buffer.from("unchanged-x64-zip-content");
    const armSha = createHash("sha512").update(armBytes).digest("base64");
    const x64Sha = createHash("sha512").update(x64Bytes).digest("base64");

    await realFsPromises.writeFile(armZip, armBytes);
    await realFsPromises.writeFile(`${armZip}.blockmap`, "stale-arm-blockmap");
    await realFsPromises.writeFile(x64Zip, x64Bytes);
    await realFsPromises.writeFile(`${x64Zip}.blockmap`, "valid-x64-blockmap");
    await realFsPromises.writeFile(
      path.join(dir, "latest-mac.yml"),
      [
        "version: 0.2.0",
        "files:",
        "  - url: VoxaGame-0.2.0-mac-arm64.zip",
        "    sha512: PRE_STAPLE_ARM_SHA==",
        "    size: 10",
        "    blockMapSize: 18",
        "  - url: VoxaGame-0.2.0-mac-x64.zip",
        `    sha512: ${x64Sha}`,
        `    size: ${x64Bytes.byteLength}`,
        "    blockMapSize: 18",
        "path: VoxaGame-0.2.0-mac-arm64.zip",
        "sha512: PRE_STAPLE_ARM_SHA==",
        "releaseDate: '2026-12-15T12:00:00.000Z'",
        "",
      ].join("\n"),
      "utf8",
    );

    existsSyncMock.mockImplementation((p: FsType.PathLike) => realFs.existsSync(p));
    renameMock.mockImplementation((from: FsType.PathLike, to: FsType.PathLike) =>
      realFsPromises.rename(from, to),
    );
    rmMock.mockImplementation((target: FsType.PathLike, opts?: FsType.RmOptions) =>
      realFsPromises.rm(target, opts),
    );

    const first = await syncMacUpdateMetadataInDir(dir);
    expect(first.updated).toBe(true);
    expect(first.updatedFiles).toEqual(["VoxaGame-0.2.0-mac-arm64.zip"]);
    expect(first.removedBlockmaps).toEqual([`${armZip}.blockmap`]);
    expect(realFs.existsSync(`${armZip}.blockmap`)).toBe(false);
    expect(realFs.existsSync(`${x64Zip}.blockmap`)).toBe(true);

    const syncedYaml = await realFsPromises.readFile(path.join(dir, "latest-mac.yml"), "utf8");
    expect(syncedYaml).toContain(`    sha512: ${armSha}`);
    expect(syncedYaml).toContain(`    size: ${armBytes.byteLength}`);
    expect(syncedYaml).toContain(`path: VoxaGame-0.2.0-mac-arm64.zip\nsha512: ${armSha}`);
    expect(syncedYaml).toContain("blockMapSize: 18"); // preserved on unchanged x64 entry

    // Idempotent second run changes nothing
    const second = await syncMacUpdateMetadataInDir(dir);
    expect(second).toEqual({ updated: false, updatedFiles: [], removedBlockmaps: [] });

    // No-op when latest-mac.yml is absent
    const emptyDir = await makeTempDir();
    const missingRes = await syncMacUpdateMetadataForArtifacts([path.join(emptyDir, "missing.zip")]);
    expect(missingRes).toEqual({ updatedMetadataFiles: [], removedBlockmaps: [] });
  });
});
