// Keep the native CLI inside the disposable runner. Never install or replace an application.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const { GITHUB_ACTIONS, RUNNER_TEMP, GITHUB_PATH } = process.env;
if (GITHUB_ACTIONS !== "true" || !RUNNER_TEMP || !GITHUB_PATH) throw new Error("CI runner required");

// https://download.blender.org/release/Blender5.3/blender-5.3.0.sha256
const archives = {
  "darwin-arm64": ["macos-arm64.dmg", "2d802b54766741e612cead50b03ebbc8eb64dadc71eda932573d256b8a784720"],
  "win32-x64": ["windows-x64.zip", "3ac567a63d59d9934f7b9213bfb27ba05760e1fb366f8f55c381573ec3eabfa8"],
  "win32-arm64": ["windows-arm64.zip", "c2e2ec602356fe2a33325538dc58c5a0c0ae068dfd0b3874d65de933df918452"],
  "linux-x64": ["linux-x64.tar.xz", "dacb8264197a3f7fda6001285a5a506fc97ee943881261c2c3bd63c882f22e05"],
};
const [suffix, expected] = archives[process.platform + "-" + process.arch];
const name = "blender-5.3.0-" + suffix;
const root = mkdtempSync(join(realpathSync(RUNNER_TEMP), "modeling-"));
const file = join(root, name);
const run = (command, args) => execFileSync(command, args, { stdio: "inherit" });
run("curl", ["-fsSL", "--retry", "3", "-o", file, "https://download.blender.org/release/Blender5.3/" + name]);
const hash = createHash("sha256");
for await (const chunk of createReadStream(file)) hash.update(chunk);
if (hash.digest("hex") !== expected) throw new Error("Blender archive checksum mismatch");

let binary;
if (process.platform === "darwin") {
  const mount = join(root, "volume");
  mkdirSync(mount);
  run("hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, file]);
  try {
    run("ditto", [join(mount, "Blender.app"), join(root, "Blender.app")]);
  } finally {
    run("hdiutil", ["detach", mount]);
  }
  binary = join(root, "Blender.app", "Contents", "MacOS", "Blender");
} else {
  run("tar", ["-xf", file, "-C", root]);
  binary = join(root, name.replace(/\.(zip|tar\.xz)$/, ""), process.platform === "win32" ? "blender.exe" : "blender");
}
run(binary, ["--version"]);
appendFileSync(GITHUB_PATH, dirname(binary) + "\n");
