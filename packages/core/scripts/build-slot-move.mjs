import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildWindowsHelper } from "./build-win-drive-helper.mjs";

const name = "pressmake-slot-move";
if (process.platform === "win32") {
  buildWindowsHelper(name, process.arch);
} else if (process.platform === "darwin" || process.platform === "linux") {
  const bin = new URL("../dist/bin/", import.meta.url);
  mkdirSync(bin, { recursive: true });
  const src = fileURLToPath(new URL("../native/" + name + ".c", import.meta.url));
  execFileSync("cc", ["-O2", "-Wall", "-Werror", src, "-o", fileURLToPath(new URL(name, bin))], { stdio: "inherit" });
}
