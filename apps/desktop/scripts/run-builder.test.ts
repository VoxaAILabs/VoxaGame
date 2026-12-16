import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, renameMock, rmMock, verifyMacAppMock, verifyMacDmgMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  renameMock: vi.fn(),
  rmMock: vi.fn(),
  verifyMacAppMock: vi.fn(),
  verifyMacDmgMock: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: spawnMock,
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
vi.mock("./verify-mac-app.mjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./verify-mac-app.mjs")>();
  return {
    ...actual,
    verifyMacApp: verifyMacAppMock,
    verifyMacDmg: verifyMacDmgMock,
  };
});

import notarizeMacApp, {
  afterAllArtifactBuild,
  artifactBuildCompleted,
  MAC_SKIP_NOTARIZE_ENV,
  resetMacBuildHookState,
} from "./notarize-mac.mjs";
import {
  createBuilderInvocation,
  MAC_DIR_NON_MACHO_SIGN_IGNORE,
  MAC_NON_MACHO_SIGN_IGNORE,
  parseBuilderCliArgs,
} from "./run-builder.mjs";

const signing = {
  name: "A".repeat(40),
  team: "63ALH54858",
};

function makeSpawnSuccess(stdout = "") {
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
    child.emit("close", 0, null);
  });
  return child;
}

beforeEach(() => {
  resetMacBuildHookState();
  spawnMock.mockReset();
  renameMock.mockReset();
  rmMock.mockReset();
  verifyMacAppMock.mockReset();
  verifyMacDmgMock.mockReset();
  spawnMock.mockImplementation(() => makeSpawnSuccess());
  renameMock.mockResolvedValue(undefined);
  rmMock.mockResolvedValue(undefined);
  verifyMacAppMock.mockResolvedValue(signing.team);
  verifyMacDmgMock.mockResolvedValue(signing.team);
});

afterEach(() => {
  resetMacBuildHookState();
  vi.unstubAllEnvs();
});

describe("run-builder CLI argument and macOS signing configuration", () => {
  it("parses --dir, --arch, and optional --targets flags", () => {
    expect(parseBuilderCliArgs(["--dir", "--arch", "x64"])).toEqual({
      isDirOnly: true,
      arch: "x64",
    });
    expect(parseBuilderCliArgs(["--targets", "zip", "--arch", "arm64"])).toEqual({
      isDirOnly: false,
      arch: "arm64",
      macTargets: ["zip"],
    });
    expect(parseBuilderCliArgs([])).toEqual({
      isDirOnly: false,
      arch: process.arch,
    });
  });

  it("keeps electron-builder.yml signIgnore and lifecycle hooks aligned with run-builder", () => {
    const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
    const desktopDir = path.join(scriptsDir, "..");
    const builderYaml = readFileSync(path.join(desktopDir, "electron-builder.yml"), "utf8");

    expect(MAC_DIR_NON_MACHO_SIGN_IGNORE).toBe(MAC_NON_MACHO_SIGN_IGNORE);
    expect(builderYaml).toContain(`signIgnore: '${MAC_NON_MACHO_SIGN_IGNORE}'`);
    expect(builderYaml).toContain("afterSign: scripts/notarize-mac.mjs");
    expect(builderYaml).toContain("artifactBuildCompleted: scripts/notarize-mac.mjs");
    expect(builderYaml).toContain("afterAllArtifactBuild: scripts/notarize-mac.mjs");
    expect(builderYaml).toContain("appId: com.pressmake.desktop");
    expect(builderYaml).toContain("productName: VoxaGame");
    expect(builderYaml).toMatch(/publish:\s*\n\s+provider:\s*github\s*\n\s+owner:\s*VoxaAILabs\s*\n\s+repo:\s*VoxaGame\s*\n\s+releaseType:\s*release/);
  });

  it("disables online TSA timestamps and skips non-Mach-O static assets for signed macOS --dir builds while preserving Developer ID identity", () => {
    const plan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: { PATH: "/usr/bin", APPLE_ID: "secret-apple-id" },
    });

    expect(path.basename(plan.stageDir)).toBe("build-stage-signed");
    expect(plan.stageArgs).toEqual(["--platform", "darwin", "--arch", "arm64", "--signed-mac"]);
    expect(plan.requireMacTimestamp).toBe(false);
    expect(plan.notarizationMode).toBe("none");
    expect(plan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--config.forceCodeSigning=true",
      "--config.directories.output=../release/signed",
      `--config.mac.signIgnore=${MAC_NON_MACHO_SIGN_IGNORE}`,
      "--config.mac.timestamp=none",
      "--mac",
      "dir",
      "--arm64",
    ]);
    expect(plan.builderEnv.CSC_NAME).toBe(signing.name);
    expect(plan.builderEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBe(signing.team);
    expect(plan.builderEnv.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    expect(plan.stageEnv.CSC_NAME).toBeUndefined();
    expect(plan.stageEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBeUndefined();
    expect(plan.stageEnv.APPLE_ID).toBeUndefined();
  });

  it("requires secure online TSA timestamps while still injecting unified non-Mach-O signIgnore when notarization credentials are active", () => {
    const keychainPlan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: { APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary" },
    });

    expect(keychainPlan.shouldNotarize).toBe(true);
    expect(keychainPlan.requireMacTimestamp).toBe(true);
    expect(keychainPlan.notarizationMode).toBe("app-direct");
    expect(keychainPlan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--config.forceCodeSigning=true",
      "--config.directories.output=../release/signed",
      `--config.mac.signIgnore=${MAC_NON_MACHO_SIGN_IGNORE}`,
      "--mac",
      "dir",
      "--arm64",
    ]);
    expect(keychainPlan.builderArgs.some((arg) => arg.includes("timestamp=none"))).toBe(false);
    expect(keychainPlan.stageEnv.APPLE_NOTARY_KEYCHAIN_PROFILE).toBeUndefined();
    expect(keychainPlan.builderEnv.APPLE_NOTARY_KEYCHAIN_PROFILE).toBe("pressmake-notary");

    const apiKeyDistPlan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: false,
      signing,
      env: {
        APPLE_API_KEY: "/tmp/AuthKey.p8",
        APPLE_API_KEY_ID: "KEYID12345",
        APPLE_API_ISSUER: "issuer-uuid",
      },
    });
    expect(apiKeyDistPlan.shouldNotarize).toBe(true);
    expect(apiKeyDistPlan.requireMacTimestamp).toBe(true);
    expect(apiKeyDistPlan.notarizationMode).toBe("dmg-single-submission");
    expect(apiKeyDistPlan.builderArgs).toContain(`--config.mac.signIgnore=${MAC_NON_MACHO_SIGN_IGNORE}`);
    expect(apiKeyDistPlan.builderArgs.some((arg) => arg.includes("timestamp=none"))).toBe(false);
    expect(apiKeyDistPlan.stageEnv.APPLE_API_KEY).toBeUndefined();
    expect(apiKeyDistPlan.builderEnv.APPLE_API_KEY).toBe("/tmp/AuthKey.p8");

    const zipOnlyPlan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: false,
      macTargets: ["zip"],
      signing,
      env: { APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary" },
    });
    expect(zipOnlyPlan.shouldNotarize).toBe(true);
    expect(zipOnlyPlan.requireMacTimestamp).toBe(true);
    expect(zipOnlyPlan.notarizationMode).toBe("app-direct");
    expect(zipOnlyPlan.builderArgs).toContain(`--config.mac.signIgnore=${MAC_NON_MACHO_SIGN_IGNORE}`);
    expect(zipOnlyPlan.builderArgs.slice(-3)).toEqual(["--mac", "zip", "--arm64"]);
  });

  it("allows fast local --dir builds to skip timestamps only when notarization is explicitly opted out via PRESSMAKE_MAC_SKIP_NOTARIZE=1", () => {
    const fastLocalPlan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: {
        APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary",
        PRESSMAKE_MAC_SKIP_NOTARIZE: "1",
      },
    });

    expect(fastLocalPlan.shouldNotarize).toBe(false);
    expect(fastLocalPlan.requireMacTimestamp).toBe(false);
    expect(fastLocalPlan.notarizationMode).toBe("none");
    expect(fastLocalPlan.builderArgs).toContain("--config.mac.timestamp=none");
    expect(fastLocalPlan.builderArgs).toContain(`--config.mac.signIgnore=${MAC_NON_MACHO_SIGN_IGNORE}`);
    expect(fastLocalPlan.builderEnv.PRESSMAKE_MAC_SKIP_NOTARIZE).toBe("1");
    expect(fastLocalPlan.builderEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBe(signing.team);
    expect(fastLocalPlan.builderEnv.CSC_NAME).toBe(signing.name);

    // Formal dmg/zip releases NEVER skip timestamps even when PRESSMAKE_MAC_SKIP_NOTARIZE=1,
    // while still injecting unified non-Mach-O signIgnore to avoid signing 415+ static assets.
    const releaseSkippedNotarize = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: false,
      signing,
      env: {
        APPLE_NOTARY_KEYCHAIN_PROFILE: "pressmake-notary",
        PRESSMAKE_MAC_SKIP_NOTARIZE: "1",
      },
    });
    expect(releaseSkippedNotarize.shouldNotarize).toBe(false);
    expect(releaseSkippedNotarize.requireMacTimestamp).toBe(true);
    expect(releaseSkippedNotarize.notarizationMode).toBe("none");
    expect(releaseSkippedNotarize.builderArgs).toContain(`--config.mac.signIgnore=${MAC_NON_MACHO_SIGN_IGNORE}`);
    expect(releaseSkippedNotarize.builderArgs.some((arg) => arg.includes("timestamp=none"))).toBe(false);
  });

  it("restores full online timestamps on --dir when PRESSMAKE_MAC_TIMESTAMP=1 while keeping non-Mach-O signIgnore", () => {
    const plan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing,
      env: { PRESSMAKE_MAC_TIMESTAMP: "1" },
    });

    expect(plan.requireMacTimestamp).toBe(true);
    expect(plan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--config.forceCodeSigning=true",
      "--config.directories.output=../release/signed",
      `--config.mac.signIgnore=${MAC_NON_MACHO_SIGN_IGNORE}`,
      "--mac",
      "dir",
      "--arm64",
    ]);
    expect(plan.builderEnv.CSC_NAME).toBe(signing.name);
    expect(plan.builderEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBe(signing.team);
  });

  it("always keeps hardenedRuntime + online TSA timestamping + unified non-Mach-O signIgnore for formal release dmg/zip builds", () => {
    const plan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: false,
      signing,
      env: { PRESSMAKE_MAC_TIMESTAMP: "0" },
    });

    expect(plan.requireMacTimestamp).toBe(true);
    expect(plan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--config.forceCodeSigning=true",
      "--config.directories.output=../release/signed",
      `--config.mac.signIgnore=${MAC_NON_MACHO_SIGN_IGNORE}`,
      "--mac",
      "dmg",
      "zip",
      "--arm64",
    ]);
    expect(plan.builderArgs.some((arg) => arg.includes("timestamp=none"))).toBe(false);
  });

  it("keeps certificate-free macOS CI builds unsigned without Developer ID overrides", () => {
    const plan = createBuilderInvocation({
      platform: "darwin",
      arch: "arm64",
      isDirOnly: true,
      signing: null,
      env: { CSC_IDENTITY_AUTO_DISCOVERY: "false", CSC_NAME: "stale" },
    });

    expect(path.basename(plan.stageDir)).toBe("build-stage");
    expect(plan.stageArgs).toEqual(["--platform", "darwin", "--arch", "arm64"]);
    expect(plan.builderArgs).toEqual([
      "--config",
      "electron-builder.yml",
      "--publish",
      "never",
      "--mac",
      "dir",
      "--arm64",
    ]);
    expect(plan.builderEnv.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
    expect(plan.builderEnv.CSC_NAME).toBeUndefined();
    expect(plan.builderEnv.PRESSMAKE_MAC_EXPECTED_TEAM).toBeUndefined();
  });

  it("keeps Windows and Linux target selection unchanged", () => {
    expect(
      createBuilderInvocation({ platform: "win32", arch: "x64", isDirOnly: true, signing: null, env: {} }).builderArgs,
    ).toEqual(["--config", "electron-builder.yml", "--publish", "never", "--win", "dir", "--x64"]);
    expect(
      createBuilderInvocation({ platform: "linux", arch: "x64", isDirOnly: false, signing: null, env: {} }).builderArgs,
    ).toEqual(["--config", "electron-builder.yml", "--publish", "never", "--linux", "AppImage", "--x64"]);
  });

  it("only ignores non-Mach-O static resource files and never skips Mach-O binaries or bundles", () => {
    const ignoreRe = new RegExp(MAC_NON_MACHO_SIGN_IGNORE);

    for (const staticResource of [
      "Contents/Frameworks/Electron Framework.framework/Resources/uk.lproj/locale.pak",
      "Contents/Frameworks/Electron Framework.framework/Resources/icudtl.dat",
      "Contents/Frameworks/Electron Framework.framework/Resources/v8_context_snapshot.arm64.bin",
      "Contents/Frameworks/Electron Framework.framework/Resources/MainMenu.nib",
      "Contents/Resources/icon.icns",
      "Contents/Resources/pressmake-runtime/art-kit/hdri/night-city.hdr",
      "Contents/Resources/pressmake-runtime/art-kit/models/city_kit.glb",
      "Contents/Resources/pressmake-runtime/art-kit/pbr/asphalt_diff.jpg",
      "Contents/Resources/pressmake-runtime/templates/sunlit-cove/assets/hero-boat.png",
      "Contents/Resources/pressmake-runtime/engine-libs/three/examples/fonts/ttf/kenpixel.ttf",
      "Contents/Resources/pressmake-runtime/worker/behavior-module-quickjs.wasm",
    ]) {
      expect(ignoreRe.test(staticResource)).toBe(true);
    }

    for (const executableOrBundle of [
      "Contents/MacOS/VoxaGame",
      "Contents/Frameworks/VoxaGame Helper.app",
      "Contents/Frameworks/VoxaGame Helper (Renderer).app/Contents/MacOS/VoxaGame Helper (Renderer)",
      "Contents/Frameworks/Electron Framework.framework",
      "Contents/Frameworks/Electron Framework.framework/Electron Framework",
      "Contents/Frameworks/Electron Framework.framework/Libraries/libffmpeg.dylib",
      "Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler",
      "Contents/Frameworks/Squirrel.framework/Resources/ShipIt",
      "Contents/Resources/app.asar",
      "Contents/Resources/pressmake-runtime/sharp/node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64-0.35.6.node",
      "Contents/Resources/pressmake-runtime/sharp/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.8.dylib",
      "Contents/Resources/pressmake-runtime/worker/node_modules/@esbuild/darwin-arm64/bin/esbuild",
      "Contents/Resources/pressmake-runtime/native/addon.so",
    ]) {
      expect(ignoreRe.test(executableOrBundle)).toBe(false);
    }
  });
});

describe("pack:dist macOS single-submission notarization and dual-staple orchestration", () => {
  const outDir = "/tmp/release/signed";
  const appOutDir = path.join(outDir, "mac-arm64");
  const appPath = path.join(appOutDir, "VoxaGame.app");
  const dmgPath = path.join(outDir, "VoxaGame-0.1.0-mac-arm64.dmg");
  const zipPath = path.join(outDir, "VoxaGame-0.1.0-mac-arm64.zip");
  const macPackager = {
    forceCodeSigning: true,
    platform: { name: "mac", nodeName: "darwin" },
    appInfo: { productFilename: "VoxaGame" },
    computeAppOutDir: () => appOutDir,
  };

  it("defers afterSign when .dmg is built, signs .dmg with timestamp, runs 1x notarytool on .dmg, staples+validates both .dmg and .app, and refreshes .zip from stapled .app", async () => {
    vi.stubEnv("CSC_NAME", signing.name);
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", signing.team);
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "");

    // 1. afterSign: verifies .app and defers notarization (0 spawns)
    await notarizeMacApp({
      electronPlatformName: "darwin",
      arch: 3,
      appOutDir,
      targets: [{ name: "dmg" }, { name: "zip" }],
      packager: macPackager,
    });
    expect(verifyMacAppMock).toHaveBeenCalledTimes(1);
    expect(verifyMacAppMock).toHaveBeenCalledWith(appPath, signing.team);
    expect(spawnMock).not.toHaveBeenCalled();

    // 2. artifactBuildCompleted for DMG (+ .dmg.blockmap sidecar which must be ignored)
    await artifactBuildCompleted({
      file: `${dmgPath}.blockmap`,
      arch: 3,
      target: { name: "dmg", outDir },
      packager: macPackager,
    });
    await artifactBuildCompleted({
      file: dmgPath,
      arch: 3,
      target: { name: "dmg", outDir },
      packager: macPackager,
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]?.[0]).toBe("/usr/bin/codesign");
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(["--force", "--timestamp", "--sign", signing.name, dmgPath]);
    expect(verifyMacDmgMock).toHaveBeenCalledWith(dmgPath, signing.team);

    // 3. artifactBuildCompleted for ZIP (+ .zip.blockmap sidecar arriving afterwards must NOT overwrite zipPath)
    await artifactBuildCompleted({
      file: zipPath,
      arch: 3,
      target: { name: "zip", outDir },
      packager: macPackager,
    });
    await artifactBuildCompleted({
      file: `${zipPath}.blockmap`,
      arch: 3,
      target: { name: "zip", outDir },
      packager: macPackager,
    });

    // 4. afterAllArtifactBuild: single notarytool submit on .dmg + dual staple/validate + ditto refresh of .zip
    await afterAllArtifactBuild({
      outDir,
      artifactPaths: [dmgPath, `${dmgPath}.blockmap`, zipPath, `${zipPath}.blockmap`],
      platformToTargets: new Map([[{ name: "mac", nodeName: "darwin" }, new Map()]]),
      configuration: { forceCodeSigning: true, productName: "VoxaGame" },
    });

    const notaryCalls = spawnMock.mock.calls.filter(
      ([_cmd, args]) => Array.isArray(args) && args.includes("notarytool"),
    );
    expect(notaryCalls).toHaveLength(1);
    expect(notaryCalls[0]?.[1]).toEqual(
      expect.arrayContaining(["notarytool", "submit", dmgPath, "--keychain-profile", "pressmake-notary", "--wait"]),
    );

    const staplerCalls = spawnMock.mock.calls.filter(
      ([cmd, args]) => cmd === "xcrun" && Array.isArray(args) && args[0] === "stapler",
    );
    expect(staplerCalls.map(([, args]) => args)).toEqual([
      ["stapler", "staple", dmgPath],
      ["stapler", "validate", dmgPath],
      ["stapler", "staple", appPath],
      ["stapler", "validate", appPath],
    ]);

    const dittoCalls = spawnMock.mock.calls.filter(([cmd]) => cmd === "ditto");
    expect(dittoCalls).toHaveLength(1);
    expect(dittoCalls[0]?.[1]).toEqual([
      "-c",
      "-k",
      "--keepParent",
      appPath,
      expect.stringContaining(`${zipPath}.stapled-`),
    ]);
    expect(renameMock).toHaveBeenCalledWith(expect.stringContaining(`${zipPath}.stapled-`), zipPath);
  });

  it("falls back to single .app notarization + staple before .zip packaging when the build has no .dmg target", async () => {
    vi.stubEnv("CSC_NAME", signing.name);
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", signing.team);
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "");

    // 1. afterSign with only zip target -> notarizes & staples .app immediately
    await notarizeMacApp({
      electronPlatformName: "darwin",
      arch: 3,
      appOutDir,
      targets: [{ name: "zip" }],
      packager: macPackager,
    });

    // 2. artifactBuildCompleted for zip + afterAllArtifactBuild -> zero duplicate submissions
    await artifactBuildCompleted({
      file: zipPath,
      arch: 3,
      target: { name: "zip", outDir },
      packager: macPackager,
    });
    await afterAllArtifactBuild({
      outDir,
      artifactPaths: [zipPath],
      platformToTargets: new Map([[{ name: "mac", nodeName: "darwin" }, new Map()]]),
      configuration: { forceCodeSigning: true, productName: "VoxaGame" },
    });

    const notaryCalls = spawnMock.mock.calls.filter(
      ([_cmd, args]) => Array.isArray(args) && args.includes("notarytool"),
    );
    expect(notaryCalls).toHaveLength(1);
    expect(notaryCalls[0]?.[1]).toEqual(
      expect.arrayContaining(["notarytool", "submit", expect.stringMatching(/\.notarize\.zip$/), "--wait"]),
    );

    const staplerCalls = spawnMock.mock.calls.filter(
      ([cmd, args]) => cmd === "xcrun" && Array.isArray(args) && args[0] === "stapler",
    );
    expect(staplerCalls.map(([, args]) => args)).toEqual([
      ["stapler", "staple", appPath],
      ["stapler", "validate", appPath],
    ]);
    expect(verifyMacDmgMock).not.toHaveBeenCalled();
    expect(renameMock).not.toHaveBeenCalled();
  });

  it("skips all notarization and stapling under PRESSMAKE_MAC_SKIP_NOTARIZE=1 while keeping .app verification and .dmg timestamp signing", async () => {
    vi.stubEnv("CSC_NAME", signing.name);
    vi.stubEnv("PRESSMAKE_MAC_EXPECTED_TEAM", signing.team);
    vi.stubEnv("APPLE_NOTARY_KEYCHAIN_PROFILE", "pressmake-notary");
    vi.stubEnv(MAC_SKIP_NOTARIZE_ENV, "1");

    await notarizeMacApp({
      electronPlatformName: "darwin",
      arch: 3,
      appOutDir,
      targets: [{ name: "dmg" }, { name: "zip" }],
      packager: macPackager,
    });
    await artifactBuildCompleted({
      file: dmgPath,
      arch: 3,
      target: { name: "dmg", outDir },
      packager: macPackager,
    });
    await artifactBuildCompleted({
      file: zipPath,
      arch: 3,
      target: { name: "zip", outDir },
      packager: macPackager,
    });
    await afterAllArtifactBuild({
      outDir,
      artifactPaths: [dmgPath, zipPath],
      platformToTargets: new Map([[{ name: "mac", nodeName: "darwin" }, new Map()]]),
      configuration: { forceCodeSigning: true, productName: "VoxaGame" },
    });

    expect(verifyMacAppMock).toHaveBeenCalledWith(appPath, signing.team);
    expect(verifyMacDmgMock).toHaveBeenCalledWith(dmgPath, signing.team);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock.mock.calls[0]?.[0]).toBe("/usr/bin/codesign");
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(["--force", "--timestamp", "--sign", signing.name, dmgPath]);
    expect(renameMock).not.toHaveBeenCalled();
  });
});
