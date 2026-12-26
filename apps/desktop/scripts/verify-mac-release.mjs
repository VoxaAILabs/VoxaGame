import { execFileSync, spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { planCiMatrix } from "../../../.github/scripts/plan-ci-matrix.mjs";
import { computeFileSha512Base64AndSize } from "./notarize-mac.mjs";
import { readLocalSigningIdentity, verifyMacApp, verifyMacDmg } from "./verify-mac-app.mjs";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const label = "macOS arm64";

// Use the existing release matrix so a new Mac shard cannot silently go missing.
export function verifyMacRun(run, sha) {
  if (!/^[a-f0-9]{40}$/.test(sha) || run.headSha !== sha ||
      !/^https:\/\/github\.com\/VoxaAILabs\/VoxaGame\/actions\/runs\/\d+$/.test(run.url) ||
      run.workflowName !== "VoxaGame Cross-Platform CI" || !["workflow_dispatch", "push"].includes(run.event)) {
    throw Error("Expected VoxaGame CI for the exact release commit");
  }
  const plan = planCiMatrix({ eventName: "workflow_dispatch", inputs: { include_macos: true } });
  const expected = [
    `Build shared outputs (${label})`, `Build, Typecheck & Unit (${label})`,
    `Blender and Seatbelt (${label}) (${label})`,
    ...plan.browser_shards.filter(s => s.label === label).map(s => `Browser Gates (${s.displayName})`),
  ];
  const missing = expected.filter(name => {
    const jobs = run.jobs.filter(job => job.name === name);
    return jobs.length !== 1 || jobs[0].conclusion !== "success";
  });
  if (missing.length) throw Error("Missing or unsuccessful Mac checks: " + missing.join(", "));
  if (run.status !== "completed") throw Error("Incomplete CI evidence");
  const failed = run.jobs.filter(j => !["success", "skipped"].includes(j.conclusion));
  const unrelated = failed.filter(j => /\(Windows (?:x64|arm64)(?: · .+)?\)$/.test(j.name));
  const smokeJobs = run.jobs.filter(j => j.name === `Desktop Package & Smoke (${label})`);
  if (smokeJobs.length > 1) throw Error("Duplicate Mac smoke jobs");
  const [smoke] = smokeJobs;
  // CI skips the entire packaging matrix when another platform fails.
  // Only the actual signed-package smoke below may replace that missing run.
  const matrixSkipped = run.jobs.some(j => j.name === "Desktop Package & Smoke (${{ matrix.label }})" && j.conclusion === "skipped");
  if (smoke?.conclusion !== "success" && !(unrelated.length && !smoke && matrixSkipped)) {
    throw Error(`Missing or unsuccessful Desktop Package & Smoke (${label})`);
  }
  if (failed.length !== unrelated.length ||
      !(run.conclusion === "success" || (run.conclusion === "failure" && unrelated.length > 0))) {
    throw Error("Unresolved shared CI failure");
  }
  return { otherFailures: unrelated.map(j => j.name), macCiSmoke: smoke?.conclusion ?? "matrix-skipped" };
}

// Re-read the bytes after signing and stapling. Do not rewrite a stale feed.
export async function verifyMacFeed(dir, version) {
  const { parseUpdateInfo, resolveFiles, findFile } = require("electron-updater/out/providers/Provider.js");
  const { MacUpdater } = require("electron-updater/out/MacUpdater.js");
  const name = "latest-mac.yml";
  const base = new URL(`https://github.com/VoxaAILabs/VoxaGame/releases/download/v${version}/`);
  const feed = parseUpdateInfo(await readFile(path.join(dir, name), "utf8"), name, base);
  if (feed.version !== version || !Array.isArray(feed.files)) throw Error("Unexpected macOS feed version or files");
  const files = MacUpdater.filterFilesForArch(resolveFiles(feed, base), true);
  const zip = findFile(files, "zip", ["pkg", "dmg"]);
  if (!zip || zip.info.url !== feed.path || feed.sha512 !== zip.info.sha512) throw Error("Updater ZIP mismatch");
  const assets = {};
  for (const ext of ["zip", "dmg"]) {
    const file = `VoxaGame-${version}-mac-arm64.${ext}`;
    const matches = files.filter(f => f.info.url === file);
    const target = path.join(dir, file);
    if (matches.length !== 1 || !(await lstat(target)).isFile()) throw Error("Missing or duplicate " + file);
    const { sha512, size } = await computeFileSha512Base64AndSize(target);
    const info = matches[0].info;
    if (!size || size !== info.size || sha512 !== info.sha512) throw Error("Stale release metadata for " + file);
    assets[ext] = { file, sha512, size };
  }
  if (files.length !== 2 || zip.info.url !== assets.zip.file) throw Error("Unexpected ARM64 update artifact");
  return assets;
}

// Reproduce the code from committed objects. Neither the signing machine's
// build tree nor older exported releases need a .git directory or a new stamp.
export async function rebuildReference(root, checkout, sha) {
  const source = path.join(root, "source"), archive = path.join(root, "source.tar");
  await mkdir(source);
  execFileSync("git", ["archive", "--format=tar", "-o", archive, sha], { cwd: checkout });
  execFileSync("/usr/bin/tar", ["-xf", archive, "-C", source]);
  const { PATH, HOME, TMPDIR, npm_config_store_dir } = process.env;
  const options = { cwd: source, stdio: "inherit",
    env: { PATH, HOME, TMPDIR, npm_config_store_dir, CI: "1", CSC_IDENTITY_AUTO_DISCOVERY: "false" } };
  execFileSync("pnpm", ["install", "--frozen-lockfile", "--offline", "--ignore-scripts"], options);
  execFileSync("pnpm", ["-r", "--filter", "@pressmake/desktop...", "--filter", "@pressmake/cli...", "--if-present", "build"], options);
  execFileSync("pnpm", ["--filter", "@pressmake/desktop", "stage", "--platform", "darwin", "--arch", "arm64"], options);
  return path.join(source, "apps/desktop/build-stage");
}

export async function comparePackagedCode(app, stage) {
  const builder = createRequire(require.resolve("electron-builder"));
  const asar = createRequire(builder.resolve("app-builder-lib"))("@electron/asar");
  const resources = path.join(app, "Contents/Resources");
  const archive = path.join(resources, "app.asar");
  const { parseUpdateInfo } = require("electron-updater/out/providers/Provider.js");
  const settings = parseUpdateInfo(await readFile(path.join(resources, "app-update.yml"), "utf8"), "app-update.yml");
  if (settings.provider !== "github" || settings.owner !== "VoxaAILabs" || settings.repo !== "VoxaGame" ||
      settings.releaseType !== "release") throw Error("Unexpected update channel");
  const packaged = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
  const staged = JSON.parse(await readFile(path.join(stage, "package.json"), "utf8"));
  if (packaged.version !== staged.version || packaged.main !== staged.main) throw Error("Unexpected application entry or version");
  let compared = 0;
  for (const dir of ["dist", "renderer", "extra-runtime/worker"]) {
    const worker = dir === "extra-runtime/worker";
    const entries = await readdir(path.join(stage, dir), { recursive: !worker });
    const previous = compared;
    for (const name of entries) {
      if (worker && !name.endsWith(".mjs")) continue;
      const relative = path.join(dir, name);
      const reference = path.join(stage, relative);
      if (!(await lstat(reference)).isFile()) continue;
      const bytes = worker ? await readFile(path.join(resources, "pressmake-runtime/worker", name))
        : asar.extractFile(archive, relative);
      if (!bytes.equals(await readFile(reference))) throw Error("Candidate differs from commit: " + relative);
      compared++;
    }
    if (compared === previous) throw Error("Empty reference code directory: " + dir);
  }
  return compared;
}

async function checkBundle(app, team, stage, version) {
  await verifyMacApp(app, team);
  const contents = path.join(app, "Contents");
  const bundleVersion = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-",
    path.join(contents, "Info.plist")], { encoding: "utf8" }).trim();
  if (bundleVersion !== version) throw Error("Signed app version mismatch");
  await comparePackagedCode(app, stage);
  execFileSync("/usr/bin/lipo", [path.join(contents, "MacOS/VoxaGame"), "-verify_arch", "arm64"]);
  const signature = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", app], { encoding: "utf8" });
  const cdHash = signature.stderr?.match(/^CDHash=([a-f0-9]+)$/m)?.[1];
  if (signature.status !== 0 || !cdHash) throw Error("Missing signed code directory hash");
  return { cdHash, ...await computeFileSha512Base64AndSize(path.join(contents, "Resources/app.asar")) };
}

async function main() {
  const [runPath, dir = path.join(desktop, "release/signed"), checkout = desktop, tag] = process.argv.slice(2);
  if (!runPath || process.platform !== "darwin" || process.arch !== "arm64") {
    throw Error("Run on Apple Silicon: node verify-mac-release.mjs <ci-run.json> [signed-directory] [git-checkout] [release-tag]");
  }
  const run = JSON.parse(await readFile(runPath, "utf8"));
  if (tag && !/^v\d+\.\d+\.\d+$/.test(tag)) throw Error("Expected a release tag, e.g. v1.2.3");
  const ref = tag ? `refs/tags/${tag}^{commit}` : "HEAD";
  const sha = execFileSync("git", ["rev-parse", "--verify", ref], { cwd: checkout, encoding: "utf8" }).trim();
  const checks = verifyMacRun(run, sha);
  const { version } = JSON.parse(execFileSync("git", ["show", sha + ":apps/desktop/package.json"],
    { cwd: checkout, encoding: "utf8" }));
  if (tag && tag !== "v" + version) throw Error("Release tag and package version differ");
  const assets = await verifyMacFeed(dir, version);
  const team = process.env.PRESSMAKE_MAC_EXPECTED_TEAM || (await readLocalSigningIdentity())?.team;
  const dmg = path.resolve(dir, assets.dmg.file);
  await verifyMacDmg(dmg, team);
  execFileSync("/usr/bin/xcrun", ["stapler", "validate", dmg]);
  const root = await mkdtemp(path.join(tmpdir(), "voxagame-release-"));
  const mount = path.join(root, "volume");
  try {
    const stage = await rebuildReference(root, checkout, sha);
    const installed = path.join(root, "installed/VoxaGame.app");
    await mkdir(mount);
    await mkdir(path.dirname(installed));
    execFileSync("/usr/bin/hdiutil", ["attach", dmg, "-mountpoint", mount, "-nobrowse", "-readonly"]);
    try {
      execFileSync("/usr/bin/ditto", [path.join(mount, "VoxaGame.app"), installed]);
    } finally {
      execFileSync("/usr/bin/hdiutil", ["detach", mount]);
    }
    const app = await checkBundle(installed, team, stage, version);
    const update = path.join(root, "update");
    execFileSync("/usr/bin/ditto", ["-x", "-k", path.resolve(dir, assets.zip.file), update]);
    const updateApp = path.join(update, "VoxaGame.app");
    const zipped = await checkBundle(updateApp, team, stage, version);
    // The existing single submission staples the sealed DMG and refreshes
    // the ZIP from the separately stapled app. Its ticket cannot be inside
    // the already signed disk image. Bind both copies by code identity.
    execFileSync("/usr/bin/xcrun", ["stapler", "validate", updateApp]);
    if (app.cdHash !== zipped.cdHash || app.sha512 !== zipped.sha512) {
      throw Error("DMG and update ZIP contain different applications");
    }
    execFileSync(process.execPath, [path.join(desktop, "scripts/run-smoke.mjs"), "--mode", "packaged",
      "--executable", path.join(installed, "Contents/MacOS/VoxaGame")], { stdio: "inherit" });
    console.log(JSON.stringify({ sha, version, platform: label, ci: run.url, ...checks, assets, smoke: "passed" }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
